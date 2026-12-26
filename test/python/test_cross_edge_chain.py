"""blender -b --factory-startup --offline-mode --disable-autoexec --python-exit-code 1 -P test/python/test_cross_edge_chain.py"""
import math
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

try:
    import bmesh
    import bpy
    from mathutils import Vector
except ModuleNotFoundError:
    raise unittest.SkipTest('Requires Blender Python')

if (not bpy.app.background or '--factory-startup' not in sys.argv or bpy.data.filepath
        or '--offline-mode' not in sys.argv or bpy.app.online_access):
    raise RuntimeError('Run only in a fresh, offline, background Blender process without a model')

bpy.context.preferences.use_preferences_save = False
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'atomic_blender_mcp'))
import atomic_blender_addon as bridge
import cross_edge_chain as standalone


def ribbon():
    bpy.ops.object.select_all(action='DESELECT')
    mesh = bpy.data.meshes.new('Ribbon')
    verts = []
    for i in range(5):
        p = Vector((0.08*i*i, 0.2*i, -i))
        w = Vector((math.cos(i*0.3), math.sin(i*0.3), 0.08))
        verts.extend([p-w, p+0.25*w, p+w])  # Deliberately off-center interior vertex.
    mesh.from_pydata(verts, [], [(i, i+1, i+4, i+3) for i in range(12) if i % 3 != 2])
    obj = bpy.data.objects.new('Ribbon', mesh)
    bpy.context.collection.objects.link(obj)
    obj.location = (1, 2, 3)
    obj.rotation_euler = (0.4, -0.2, 1.2)
    obj.scale = (-1.2, 0.8, 1.7)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_mode(type='EDGE')
    bpy.ops.mesh.select_all(action='DESELECT')
    bm = bmesh.from_edit_mesh(mesh)
    bm.verts.ensure_lookup_table()
    for i in range(0, 15, 3):
        for k in (i, i+1):
            edge = bm.edges.get((bm.verts[k], bm.verts[k+1]))
            edge.select_set(True)
            if k == i:
                bm.select_history.add(edge)
    bmesh.update_edit_mesh(mesh)
    world = obj.matrix_world.copy()
    points = [world @ ((verts[i]+verts[i+2])/2) for i in range(0, 15, 3)]
    widths = [world.to_3x3() @ (verts[i+2]-verts[i]) for i in range(0, 15, 3)]
    return verts, points, widths


class CrossEdgeChainTest(unittest.TestCase):
    def setUp(self):
        # Only replace the network entry point. Blender registers the real classes and menu.
        network = patch.object(bridge, 'start_bridge')
        self.start = network.start()
        self.addCleanup(network.stop)
        self.addCleanup(self.check_registration, False, False)
        self.addCleanup(standalone.unregister)
        self.addCleanup(bridge.unregister)

    def check_registration(self, bridge_enabled, chain_enabled):
        for cls in (bridge.ATOMICMCP_OT_start, bridge.ATOMICMCP_OT_stop, bridge.ATOMICMCP_PT_panel):
            self.assertEqual(cls.is_registered, bridge_enabled)
        self.assertEqual(hasattr(bpy.types, 'MESH_OT_cross_edge_chain'), chain_enabled)
        callbacks = getattr(bpy.types.VIEW3D_MT_edit_mesh_edges.draw, '_draw_funcs', ())
        menus = (standalone.menu, bridge._cross_edge_chain.menu)
        self.assertEqual(sum(cb in menus for cb in callbacks), int(chain_enabled))
        self.assertFalse(bridge._STATE['running'])
        self.assertIsNone(bridge._STATE['sock'])
        self.assertIsNone(bridge._STATE['thread'])
        self.assertFalse(bpy.app.timers.is_registered(bridge._pump_jobs))

    def test_registration_in_both_orders(self):
        self.check_registration(False, False)
        for first, second in ((bridge, standalone), (standalone, bridge)):
            first.register()
            first.register()
            self.check_registration(first is bridge, True)
            second.register()
            second.register()
            self.check_registration(True, True)
            first.unregister()
            first.unregister()
            self.check_registration(second is bridge, True)
            second.unregister()
            second.unregister()
            self.check_registration(False, False)
        self.assertEqual(self.start.call_count, 2)

    def test_width_fallback_and_flip(self):
        x, y = Vector((1, 0, 0)), Vector((0, 1, 0))
        rows = [(i*y, y if i == 1 else x) for i in range(4)]
        bones, fallback = standalone.plan(rows, 0.2, True)
        self.assertEqual(fallback, [2])
        self.assertTrue(all(axis.dot(x) < -0.99999 for _, _, axis in bones))
        with self.assertRaises(ValueError):
            standalone.plan([(p, y) for p, _ in rows], 0.2, False)

    def test_bridge_operator_save_reload_and_pose(self):
        bridge.register()
        self.check_registration(True, True)
        verts, points, widths = ribbon()
        self.assertEqual(bpy.ops.mesh.cross_edge_chain(), {'FINISHED'})
        self.assertEqual(bpy.context.mode, 'OBJECT')
        with tempfile.TemporaryDirectory(prefix='cross-edge-', dir=bpy.app.tempdir) as tmp:
            path = str(Path(tmp) / 'ribbon.blend')
            saved = bpy.ops.wm.save_as_mainfile(filepath=path, copy=True, relative_remap=False)
            self.assertEqual(saved, {'FINISHED'})
            self.assertEqual(bpy.ops.wm.open_mainfile(filepath=path, load_ui=False), {'FINISHED'})
        self.check_registration(True, True)
        source = bpy.data.objects['Ribbon']
        self.assertEqual(len(source.data.polygons), 8)
        self.assertEqual(len(source.data.vertices), len(verts))
        self.assertTrue(all((v.co-p).length < 1e-5 for v, p in zip(source.data.vertices, verts)))
        self.assertFalse(source.modifiers or source.vertex_groups or source.parent)
        rig = bpy.context.object
        self.assertEqual(rig.type, 'ARMATURE')
        bones = list(rig.data.bones)
        self.assertEqual(len(bones), 5)
        axes = [tuple(b.matrix_local.to_3x3().col) for b in bones]
        for i, bone in enumerate(bones):
            bx, by, bz = axes[i]
            self.assertLess((bone.head_local-points[i]).length, 1e-5)
            if i:
                self.assertEqual(bone.parent, bones[i-1])
                self.assertTrue(bone.use_connect)
                self.assertGreater(bx.dot(axes[i-1][0]), 0)
            if i < 4:
                y = (points[i+1]-points[i]).normalized()
                x = (widths[i]-y*widths[i].dot(y)).normalized()
                self.assertTrue(bone.use_deform)
                self.assertFalse(bone['width_fallback'])
                self.assertGreaterEqual(bone['width_residual_deg'], 0)
                self.assertGreater(by.dot(y), 0.99999)
                self.assertGreater(abs(bx.dot(x)), 0.99999)
                self.assertGreater(bx.cross(y).dot(bz), 0.99999)
                print(f'{bone.name}: |X·width|={abs(bx.dot(x)):.8f} Y·direction={by.dot(y):.8f}')
            else:
                self.assertEqual(bone.name, 'Strip_Nub')
                self.assertFalse(bone.use_deform)
                self.assertGreater(by.dot(axes[-2][1]), 0.99999)
                self.assertGreater(bx.dot(axes[-2][0]), 0.99999)
                self.assertAlmostEqual(bone.length/bones[-2].length, 0.2, delta=1e-5)
        root = rig.pose.bones[0]
        root.rotation_mode = 'XYZ'
        for axis in (0, 2):
            root.rotation_euler[axis] = 0.25
            bpy.context.view_layer.update()
            movement = root.tail-points[1]
            self.assertGreater(movement.length, 0.01)
            self.assertLess(abs(movement.dot(axes[0][axis])), 1e-5)
            root.rotation_euler[axis] = 0
            bpy.context.view_layer.update()
            self.assertLess((root.tail-points[1]).length, 1e-5)


if __name__ == '__main__':
    if not unittest.main(argv=[__file__], exit=False, verbosity=2).result.wasSuccessful():
        raise RuntimeError('Cross Edge Chain tests failed')
