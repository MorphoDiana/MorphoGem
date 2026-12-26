"""Fit a 22-joint skeleton on a disposable Blender scene without editing the source file."""
import importlib.util
import json
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix


def fail(code):
    print("MG_RIG ERROR " + code, flush=True)
    raise ValueError(code)


def progress(percent, stage):
    print(f"MG_RIG {percent} {stage}", flush=True)


def load_rules():
    path = Path(__file__).with_name("auto-rig-vrm.py")
    spec = importlib.util.spec_from_file_location("humanoid_rules", path)
    rules = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rules)
    return rules


def get_points(obj):
    points = np.empty(len(obj.data.vertices) * 3, dtype=np.float32)
    obj.data.vertices.foreach_get("co", points)
    return points.reshape((-1, 3))


def set_points(obj, points):
    obj.data.vertices.foreach_set("co", np.ascontiguousarray(points, dtype=np.float32).ravel())
    obj.data.update()


def prepare(config):
    source = Path(config["inputPath"])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if source.suffix == ".glb":
        bpy.ops.import_scene.gltf(filepath=str(source))
    elif source.suffix == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(source), use_image_search=False, use_anim=True)
    else:
        fail("INVALID_INPUT")
    bpy.context.view_layer.update()
    objects = list(bpy.context.scene.objects)
    meshes = [o for o in objects if o.type == "MESH" and len(o.data.vertices) and len(o.data.polygons)]
    if bpy.data.armatures or bpy.data.actions or any(
        o.data.shape_keys or any(m.type == "ARMATURE" for m in o.modifiers)
        or any(v.groups for v in o.data.vertices) for o in meshes
    ):
        fail("EXISTING_RIG")
    if not meshes:
        fail("INVALID_MESH")
    if sum(len(m.data.vertices) for m in meshes) > 1_500_000:
        fail("TOO_DENSE")
    # A single uploaded file must contain its own images. Never export local
    # textures resolved from absolute file references in a foreign FBX.
    for image in bpy.data.images:
        if image.source != "FILE" or image.packed_file:
            continue
        asset = Path(bpy.path.abspath(image.filepath)).resolve()
        if not asset.is_relative_to(source.parent.resolve()) or not asset.is_file():
            fail("INVALID_INPUT")
        image.pack()
    rotation = Matrix.Rotation(math.pi if config["facing"] == "-Z" else 0, 4, "Z")
    world = [(obj, rotation @ obj.matrix_world.copy()) for obj in meshes]
    coords = []
    for obj, matrix in world:
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        obj.parent = None
        obj.matrix_world = Matrix.Identity(4)
        obj.data.transform(matrix)
        if matrix.to_3x3().determinant() < 0:
            obj.data.flip_normals()
        coords.append(get_points(obj))
    all_points = np.vstack(coords)
    if not np.isfinite(all_points).all():
        fail("INVALID_MESH")
    low, high = all_points.min(axis=0), all_points.max(axis=0)
    height = float(high[2] - low[2])
    span = float(high[0] - low[0])
    if height < 1e-6 or not (0.36 < span / height < 2.1) or high[1] - low[1] > height * 1.4:
        fail("INVALID_MESH")
    # The existing weighting rules are metric. Normalize before solving and
    # restore the original world position, scale and orientation on export.
    centre = np.array([(high[0]+low[0])/2, np.median(all_points[:, 1]), low[2]], dtype=np.float32)
    scale = 1.7 / height
    restore = rotation.inverted() @ Matrix.Translation(centre.tolist()) @ Matrix.Scale(1/scale, 4)
    for obj, points in zip(meshes, coords):
        set_points(obj, (points-centre)*scale)
    bpy.context.view_layer.update()
    return meshes, restore, (all_points-centre)*scale, span*scale/2


def describe(points, half):
    x = np.clip(np.abs(points[:, 0]) / half, 0, 1)
    z = np.clip(points[:, 2] / 1.7, 0, 1)

    def bins(axis, values, count, percentiles):
        out = []
        ids = np.minimum((axis * count).astype(np.int32), count-1)
        for i in range(count):
            section = values[ids == i]
            if section.size:
                row = [round(float(v), 4) for v in np.percentile(section, percentiles)]
                out.append([round((i+0.5)/count, 4), int(section.size), *row])
        return out

    return {"vertices":len(points), "spanOverHeight":round(2*half/1.7, 5),
            "heightSlices":bins(z, x, 40, [50, 90, 100]),
            "reachSlices":bins(x, z, 24, [50, 10, 90])}


def fit(rules, meshes, config, restore, half):
    # Piecewise monotone landmark transforms let the existing anatomical
    # weighting and region isolation operate in their calibrated T-pose.
    # Only the bone positions are mapped back. Vertex coordinates are restored
    # exactly, preserving the imported mesh and its original vertex order.
    plan = config.get("plan")
    ratio = config.get("headRatio")
    h = 1.7
    x, x0, z, z0 = [0, half], [0, half], [0, h], [0, h]
    if plan:
        x = [0, *[half*plan[k] for k in ("hipX", "shoulderX", "elbowX", "wristX")], half]
        x0 = [0, 0.125*half, 0.125*half*1.75, 0.53*half, 0.80*half, half]
        z = [0, *[h*plan[k] for k in ("ankle", "knee", "hips", "shoulder", "neck", "head")], h]
        z0 = [0, *[h*k for k in (0.055, 0.265, 0.50, 0.76, 0.815, 0.855)], h]
    elif ratio:
        z = [0, h*(1-1/ratio), h]
        z0 = [0, h*0.855, h]
    saved = {}
    if plan or ratio:
        for obj in meshes:
            points = get_points(obj)
            saved[obj] = points
            warped = points.copy()
            warped[:, 0] = np.sign(points[:, 0]) * np.interp(np.abs(points[:, 0]), x, x0)
            warped[:, 2] = np.interp(points[:, 2], z, z0)
            set_points(obj, warped)
    metrics = rules.measure_character(meshes)
    if plan:
        metrics.update({"arm_z":h*0.76, "leg_x":x0[1]})
    if metrics["leg_x"] <= 0 or metrics["leg_x"]*1.75 >= half*0.53:
        fail("INVALID_MESH")
    arm = rules.build_vrm_armature(metrics)
    arm.name = "Humanoid22"
    arm.data.name = "Humanoid22"
    progress(55, "weights")
    for i, obj in enumerate(meshes):
        rules.assign_anatomical_vrm_weights(obj, arm, metrics)
        if obj in saved:
            set_points(obj, saved.pop(obj))
        progress(55+int(28*(i+1)/len(meshes)), "weights")
    if plan or ratio:
        bpy.context.view_layer.objects.active = arm
        bpy.ops.object.mode_set(mode="EDIT")
        # Snapshot the chain before edits so connected heads/tails are not
        # transformed twice by Blender's implicit connectivity updates.
        bones = [(b, b.head.copy(), b.tail.copy()) for b in arm.data.edit_bones]

        def inverse(v):
            return (math.copysign(float(np.interp(abs(v.x), x0, x)), v.x),
                    v.y, float(np.interp(v.z, z0, z)))

        for bone, head, tail in bones:
            bone.head, bone.tail = inverse(head), inverse(tail)
        bpy.ops.object.mode_set(mode="OBJECT")
    bones = arm.data.bones
    landmarks = {}
    for key, name in [("ankle","LeftFoot"), ("knee","LeftLowerLeg"), ("hips","Hips"),
                      ("shoulder","LeftUpperArm"), ("neck","Neck"), ("head","Head")]:
        landmarks[key] = round(float(bones[name].head_local.z/h), 6)
    for key, name in [("hipX","LeftUpperLeg"), ("shoulderX","LeftUpperArm"),
                      ("elbowX","LeftLowerArm"), ("wristX","LeftHand")]:
        landmarks[key] = round(float(abs(bones[name].head_local.x)/half), 6)
    Path(config["landmarks"]).write_text(json.dumps(landmarks, allow_nan=False), encoding="utf-8")
    arm.matrix_world = restore
    bpy.context.view_layer.update()
    progress(87, "exporting")
    bpy.ops.object.select_all(action="DESELECT")
    for obj in [arm, *meshes]:
        obj.hide_set(False)
        obj.hide_render = False
        obj.select_set(True)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.export_scene.gltf(filepath=config["outputPath"], export_format="GLB",
                              use_selection=True, export_skins=True, export_animations=False,
                              export_apply=False, export_yup=True)
    progress(95, "checking")


if __name__ == "__main__":
    options = json.loads(Path(sys.argv[sys.argv.index("--")+1]).read_text(encoding="utf-8"))
    objects, restore_matrix, points, radius = prepare(options)
    if options.get("summary"):
        Path(options["summary"]).write_text(json.dumps(describe(points, radius)), encoding="utf-8")
    else:
        fit(load_rules(), objects, options, restore_matrix, radius)
