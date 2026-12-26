bl_info = {
    'name': '横边建链 | Cross Edge Chain', 'author': 'Rig Tools',
    'version': (1, 0, 0), 'blender': (4, 2, 0),
    'location': '3D 视图 > 编辑网格 > 边 > 横边建链', 'category': 'Rigging',
}

import math
import bpy
import bmesh
from bpy.props import BoolProperty, FloatProperty, StringProperty


def sections(obj):
    bm = bmesh.from_edit_mesh(obj.data)
    edges = {e for e in bm.edges if e.select and not e.hide}
    graph = {}
    for e in edges:
        for v in e.verts:
            graph.setdefault(v, []).append(e.other_vert(v))
    if any(len(n) > 2 for n in graph.values()):
        raise ValueError('横排不能分叉，请取消纵边和对角线')
    rows = []
    lookup = {}
    world = obj.matrix_world.copy()
    for first, neighbors in graph.items():
        if len(neighbors) != 1 or first in lookup:
            continue
        prev, end = None, first
        while end is not None:
            lookup[end] = len(rows)
            prev, end = end, next((v for v in graph[end] if v != prev), None)
        a, b = world @ first.co, world @ prev.co
        rows.append(((a + b) * 0.5, b - a))
    if len(graph) != len(lookup):
        raise ValueError('不支持闭环，请只选开放横排')
    if len(rows) < 2:
        raise ValueError('至少选择两排互不相连的横边，包含自由端')
    order = {}
    for e in bm.select_history:
        if isinstance(e, bmesh.types.BMEdge) and e in edges:
            order[lookup[e.verts[0]]] = None
    if len(order) != len(rows):
        raise ValueError('无法确定顺序，请清空选择，按固定端至自由端逐排 Shift 点选边')
    return [rows[i] for i in order]


def plan(rows, ratio, flip):
    dirs = [b[0] - a[0] for a, b in zip(rows, rows[1:])]
    if any(d.length < 1e-5 for d in dirs) or dirs[-1].length * ratio < 1e-5:
        raise ValueError('相邻中心重合或骨长太短，请调整选择或模型尺寸')
    axes = []
    for (_, width), d in zip(rows, dirs):
        y = d.normalized()
        x = width - y * width.dot(y)
        axes.append(x.normalized() if x.length > max(1e-9, width.length * 1e-5) else None)
    valid = [i for i, x in enumerate(axes) if x is not None]
    if not valid:
        raise ValueError('所有片宽方向均退化，无法确定滚转角')
    bones, fallback = [], []
    for i, d in enumerate(dirs):
        y = d.normalized()
        x = axes[i]
        if x is None:
            j = min(valid, key=lambda k: abs(k - i))
            x = dirs[j].rotation_difference(y) @ axes[j]
            fallback.append(i + 1)
        if bones:
            old = bones[-1]
            ref = (old[1] - old[0]).rotation_difference(y) @ old[2]
            if x.dot(ref) < 0:
                x = -x
        elif (x[max(range(3), key=lambda k: abs(x[k]))] < 0) != flip:
            x = -x
        bones.append((rows[i][0], rows[i+1][0], x))
    end = rows[-1][0]
    bones.append((end, end + dirs[-1] * ratio, bones[-1][2]))
    return bones, fallback


class MESH_OT_cross_edge_chain(bpy.types.Operator):
    bl_idname = 'mesh.cross_edge_chain'
    bl_label = '横边建链'
    bl_description = '从固定端到自由端逐排点选横边，建立独立骨架'
    bl_options = {'REGISTER', 'UNDO'}

    prefix: StringProperty(name='名称', default='Strip', maxlen=16)
    ratio: FloatProperty(name='末端长度比例', default=0.2, min=0.05, max=1)
    reverse: BoolProperty(name='反转链顺序')
    flip: BoolProperty(name='翻转宽轴和法向')

    @classmethod
    def poll(cls, context):
        return context.mode == 'EDIT_MESH' and len(context.objects_in_mode) == 1

    def invoke(self, context, event):
        return context.window_manager.invoke_props_dialog(self)

    def execute(self, context):
        obj = context.edit_object
        try:
            rows = sections(obj)
            if self.reverse:
                rows.reverse()
            bones, fallback = plan(rows, self.ratio, self.flip)
        except ValueError as exc:
            self.report({'ERROR'}, str(exc))
            return {'CANCELLED'}
        name = self.prefix.strip() or 'Strip'
        selected = list(context.selected_objects)
        arm = rig = None
        try:
            bpy.ops.object.mode_set(mode='OBJECT')
            for o in selected:
                o.select_set(False)
            arm = bpy.data.armatures.new(name)
            rig = bpy.data.objects.new(name, arm)
            context.collection.objects.link(rig)
            rig.show_in_front = True
            arm.show_axes = True
            arm.display_type = 'OCTAHEDRAL'
            rig.select_set(True)
            context.view_layer.objects.active = rig
            bpy.ops.object.mode_set(mode='EDIT')
            parent = None
            for i, (head, tail, x) in enumerate(bones):
                deform = i < len(bones) - 1
                bone = arm.edit_bones.new(f'{name}_{i+1:02d}' if deform else name + '_Nub')
                bone.head, bone.tail = head, tail
                if parent:
                    bone.parent = parent
                    bone.use_connect = True
                bone.use_deform = deform
                bone.align_roll(x.cross((tail - head).normalized()))
                if bone.x_axis.dot(x) < 0.9999:
                    raise RuntimeError('横轴校验失败，请检查几何精度')
                if deform:
                    width = rows[i][1]
                    if i+1 not in fallback:
                        bone['width_residual_deg'] = math.degrees(math.acos(min(1.0, abs(x.dot(width.normalized())))))
                    bone['width_fallback'] = i+1 in fallback
                parent = bone
            bpy.ops.object.mode_set(mode='OBJECT')
        except Exception as exc:
            if context.mode != 'OBJECT':
                bpy.ops.object.mode_set(mode='OBJECT')
            if rig:
                bpy.data.objects.remove(rig, do_unlink=True)
            if arm and not arm.users:
                bpy.data.armatures.remove(arm)
            for o in selected:
                o.select_set(True)
            context.view_layer.objects.active = obj
            bpy.ops.object.mode_set(mode='EDIT')
            self.report({'ERROR'}, str(exc))
            return {'CANCELLED'}
        self.report({'INFO'}, f'{rig.name}：{len(bones)-1} 根变形骨 + 非变形 Nub')
        if fallback:
            self.report({'WARNING'}, f'第 {fallback} 节借用相邻宽轴，请复核')
        return {'FINISHED'}


def menu(self, context):
    self.layout.operator(MESH_OT_cross_edge_chain.bl_idname)


def register(*, owner='standalone'):
    # The standalone script and bridge can load separate copies of this module.
    # Keep ownership and the original callback on the one registered RNA class.
    cls = getattr(bpy.types, MESH_OT_cross_edge_chain.__name__, None)
    if cls is None:
        cls = MESH_OT_cross_edge_chain
        bpy.utils.register_class(cls)
        bpy.types.VIEW3D_MT_edit_mesh_edges.append(menu)
        cls._cross_edge_chain_menu = menu
        cls._cross_edge_chain_owners = set()
    owners = getattr(cls, '_cross_edge_chain_owners', None)
    if owners is not None:  # Do not take over an unrelated or older installation.
        owners.add(owner)


def unregister(*, owner='standalone'):
    cls = getattr(bpy.types, MESH_OT_cross_edge_chain.__name__, None)
    owners = getattr(cls, '_cross_edge_chain_owners', None)
    if not owners or owner not in owners:
        return
    owners.remove(owner)
    if not owners:
        bpy.types.VIEW3D_MT_edit_mesh_edges.remove(cls._cross_edge_chain_menu)
        bpy.utils.unregister_class(cls)


if __name__ == '__main__':
    register()
