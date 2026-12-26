"""MorphoGem Atomic Blender MCP — 3-Stage Modeling & Closed-Loop Scoring Engine.

Stages:
  1. clay     — Pure BMesh/SubD/Boolean geometry under neutral AO+Bevel Clay override + V2 Dual-Box Scorer
  2. coloring — Compact UV_LookDev + 3D Z-Buffer multi-view delighted albedo projection + CIELAB ΔE audit
  3. material — Stylized PBR + Dual-Scale Colored AO (0.09m x 0.48m) + Blender 5.2 Studio Look-Dev + 5D Scorer
"""

from .pbr_map_generator import synthesize_pbr_maps_from_albedo

try:
    from .blender_bridge import BlenderBridge, find_blender_executable, ping_live_blender
    from .strict_structure_scorer import build_strict_structure_board, score_strict_structure_view
    from .vector_defect_scorer import (
        build_vector_defect_report_board,
        evaluate_model_stage,
        score_view_vector_5d,
    )
    from .vision_aligner import OrthoCameraSpec, extract_part_color_palette
except ImportError:
    # Bare Blender Python may lack optional cv2/PIL needed only for standalone scorer/bridge tools
    pass

__all__ = [
    "BlenderBridge",
    "OrthoCameraSpec",
    "find_blender_executable",
    "ping_live_blender",
    "extract_part_color_palette",
    "synthesize_pbr_maps_from_albedo",
    "score_strict_structure_view",
    "build_strict_structure_board",
    "score_view_vector_5d",
    "build_vector_defect_report_board",
    "evaluate_model_stage",
]
