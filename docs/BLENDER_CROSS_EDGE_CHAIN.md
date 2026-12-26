# Blender 横边建链

为发片、裙片或饰带生成一条独立骨链。选中 **N 排**横边会得到 **N−1 根变形骨和一个非变形 Nub**。工具不会改造已有骨架、挂接主体、蒙皮、分配权重或添加修改器。

## 启用方式

- **只用骨链，不启动服务**：在 Blender 文本编辑器打开并运行 `atomic_blender_mcp/cross_edge_chain.py`，本次会话生效。也可以单独从磁盘安装这个文件，不需要 MorphoGem 或桥接依赖。
- **已有 MorphoGem 实时桥接**：保留同目录的 `atomic_blender_addon.py` 和 `cross_edge_chain.py`。桥接插件注册及 MorphoGem 的 `--python` 启动入口都会加载骨链。桥接原有的服务启动行为未改变；纯离线使用时不要运行桥接脚本。两种方式同时启用只显示一个菜单项，注销其中一方不会移除另一方仍在使用的工具。

## 操作

1. 只编辑一个网格，一次处理一片。切换到边选择模式，先清空选择。
2. 从固定端到自由端逐排 **Shift 点选**横边，至少两排，并包含自由端。每排选全宽，可以是多条首尾相接的边。各排不能共享顶点；不要选纵边、对角线、分叉或闭环。顺序来自选择历史，每排须有点选记录，框选或全选不能保证顺序。
3. 在 **边 → 横边建链** 或 F3 搜索“横边建链”（`mesh.cross_edge_chain`）。可设置名称、末端长度比例、反转链顺序、翻转 X/Z 轴。完成后回到物体模式，选中新骨架。方向或位置不合适时撤销重选。

## 骨轴与边界

关节取横排两端点的**世界空间中点**，不是所有顶点的平均位置。弧形截面、厚片和急弯需人工检查。局部 Y 指向下一关节，X 是当前排两端连线在垂直于 Y 的平面上的投影，Z = X × Y。首节 X 的最大绝对分量默认朝正向，后续选择与上一节沿弯曲方向转过来的宽轴一致的符号。大幅扭转时应加密取样。Nub 延续末节方向，默认长度为末节的 20%。

投影退化时借用最近有效节的宽轴，报告节号并设置 `width_fallback`。未借轴时的 `width_residual_deg` 是结果宽轴与未投影横排连线的锐夹角，不是滚转误差。全部宽轴退化、相邻中心重合或骨长过短都会取消操作。

## 离线回归测试

仅在独立后台进程运行，不要在工作场景运行。以下为 Windows Git Bash 示例：在仓库根目录将 `BLENDER_EXE` 指向要验证的 `blender.exe`，再执行：

```bash
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  t=$(cygpath -m "$tmp")
  mkdir -p "$tmp"/{config,scripts,datafiles,extensions,cache}
  export BLENDER_USER_RESOURCES="$t" BLENDER_USER_CONFIG="$t/config"
  export BLENDER_USER_SCRIPTS="$t/scripts" BLENDER_USER_EXTENSIONS="$t/extensions"
  export BLENDER_USER_DATAFILES="$t/datafiles" BLENDER_USER_CACHE="$t/cache"
  export HOME="$t" USERPROFILE="$t" APPDATA="$t" LOCALAPPDATA="$t"
  export TEMP="$t" TMP="$t" TMPDIR="$t" PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1
  "$BLENDER_EXE" --background --factory-startup --offline-mode --disable-autoexec \
    --python-exit-code 1 --python test/python/test_cross_edge_chain.py
)
```

脚本关闭偏好自动保存，仅替换 `start_bridge()` 以阻止启动服务，实际调用桥接的 `register()` / `unregister()`，检查两种加载顺序及重复调用。合成网格含平移、旋转、镜像和非均匀缩放，五排各两条边；只在临时目录保存和重载 `.blend`。Blender 5.2.4 LTS 后台实测三项测试通过：注册生命周期、几何与重载后 X/Z 试转、退化借轴与翻转。未验证交互式菜单绘制、真实角色蒙皮或网络通信。
