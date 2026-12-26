---
schemaVersion: 1
skillId: morphogem-hybrid-routing
title: 按部件选择柔体与硬表面路线
kind: experience
stage: [bom, clay, part_views, tripo_mesh, tripo_retexture]
priority: 50
ttlDays: 90
version: "09eb281088f44ba2fb66ca740111d753d35acf4935c7ce0ec02cd4db2e34a316"
---
拆件时按主要形态标注 surfaceType。衣料、毛发和肌肉等连续曲面选 organic，核对四视图后走 Tripo 出模。装甲、武器和机械外壳选 hard_surface，先在 Blender 核准白模，再按项目设置选择本地上色或 Tripo 重贴图。软硬交界有独立轮廓和装配关系时分件，镜像件与主件保持同类。
