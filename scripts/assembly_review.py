"""Visible-projection diagnostics, not an automatic approval or an inverse material solver."""
import argparse
import io
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile


def render(mesh, out):
    import bpy
    from mathutils import Vector
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if mesh.suffix.lower() == '.glb':
        bpy.ops.import_scene.gltf(filepath=str(mesh))
    else:
        bpy.ops.import_scene.fbx(filepath=str(mesh), use_anim=False, use_image_search=False)
    scene = bpy.context.scene
    bpy.context.view_layer.update()
    points = [obj.matrix_world @ Vector(p) for obj in scene.objects
              if obj.type == 'MESH' and not obj.hide_render for p in obj.bound_box]
    if not points:
        raise ValueError('No renderable mesh')
    center = Vector([(min(axis) + max(axis)) / 2 for axis in zip(*points)])
    radius = max((p - center).length for p in points)
    if radius < 1e-6:
        raise ValueError('Degenerate mesh bounds')
    for obj in scene.objects:
        if obj.type == 'LIGHT':
            obj.hide_render = True
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 8
    scene.cycles.max_bounces = 3
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.render.film_transparent = True
    scene.world = bpy.data.worlds.new('Neutral')
    scene.world.color = (0.42, 0.42, 0.42)
    scene.view_settings.view_transform = 'AgX'
    bpy.ops.object.camera_add()
    cam = scene.camera = bpy.context.object
    cam.data.type = 'ORTHO'
    cam.data.clip_start = max(0.00001, radius * 0.01)
    cam.data.clip_end = radius * 10
    bpy.ops.object.light_add(type='SUN')
    key = bpy.context.object
    key.data.energy = 2.5
    key.data.angle = math.radians(18)
    views = []
    for elevation in (0, 25):
        for yaw in range(-150, 181, 30):
            y, e = map(math.radians, (yaw, elevation))
            direction = Vector((math.sin(y) * math.cos(e), -math.cos(y) * math.cos(e), math.sin(e)))
            q = (-direction).to_track_quat('-Z', 'Y')
            cam.location = center + direction * radius * 3
            cam.rotation_euler = q.to_euler()
            # Fixed camera-relative upper-left key, no model deformation or relighting per fit.
            key.rotation_euler = (q @ Vector((0.6, -0.8, -1))).to_track_quat('-Z', 'Y').to_euler()
            local = [q.inverted() @ (p - center) for p in points]
            cam.data.ortho_scale = 2.12 * max(max(abs(p.x), abs(p.y)) for p in local)
            image = out / f'view_{yaw}_{elevation}.png'
            scene.render.filepath = str(image)
            bpy.ops.render.render(write_still=True)
            views.append(dict(path=str(image), yawDeg=yaw, elevationDeg=elevation,
                              orthoScale=cam.data.ortho_scale, position=list(cam.location), target=list(center)))
    (out / 'cameras.json').write_text(json.dumps(views, indent=2), encoding='utf8')


# Blender's interpreter does not need the vision packages.
if __name__ == '__main__' and '--' in sys.argv and sys.argv[sys.argv.index('--') + 1:][:1] == ['render']:
    render(*map(Path, sys.argv[-2:]))
else:
    import cv2
    import numpy as np
    from PIL import Image, ImageDraw, ImageOps


SIZE = 512


def reference(args):
    with zipfile.ZipFile(args.project) as archive:
        project = json.loads(archive.read('project.json'))
        if project.get('format') != 'morphogem-project' or project.get('version') != 2:
            raise ValueError('Expected MorphoGem v2')
        graph = project['nodeGraph']
        nodes = {n['id']: n for n in graph['nodes']}
        roots = [k for k, n in nodes.items() if n['type'] == 'assembly_export'
                 and (not args.assembly_node or k == args.assembly_node)]
        if len(roots) != 1:
            raise ValueError('Select one assembly_export with --assembly-node ID')
        parents = {}
        for edge in graph['edges']:
            if edge['toPort'] in ('source', 'views', 'mesh', 'meshes', 'guide'):
                parents.setdefault(edge['toNode'], []).append(edge['fromNode'])
        seen, stack = set(), roots.copy()
        while stack:
            key = stack.pop()
            if key not in seen:
                seen.add(key)
                stack.extend(parents.get(key, []))
        sources = sorted(k for k in seen if nodes[k]['type'] == 'source_image')
        chosen = args.source_node or (sources[0] if len(sources) == 1 else None)
        if chosen not in sources:
            raise ValueError(f'Select a wired source_image with --source-node ID; available: {sources}')
        name = nodes[chosen]['data']['image']['path']
        return roots[0], chosen, name, archive.read(name)


def candidates(args, out, assembly):
    if args.candidate:
        return None, [dict(path=str(p.resolve(strict=True))) for p in args.candidate]
    blender = [args.blender, '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python']
    log = out / 'blender.log'
    mesh = args.mesh
    try:
        with log.open('wb') as stream:
            def run(script, *params):
                subprocess.run([*blender, script, '--', *params], check=True, stdout=stream, stderr=subprocess.STDOUT)
            if not mesh:
                run(Path(__file__).with_name('export-node-graph.py'), args.project.resolve(), out / 'export', '--assembly-node', assembly)
                mesh = out / 'export' / 'merged.glb'
            if mesh.suffix.lower() not in ('.glb', '.fbx'):
                raise ValueError('--mesh requires an assembled GLB or FBX')
            mesh = mesh.resolve(strict=True)
            run(__file__, 'render', mesh, out)
    except subprocess.CalledProcessError as exc:
        raise ValueError(f'Blender failed; inspect {log}') from exc
    return str(mesh), json.loads((out / 'cameras.json').read_text(encoding='utf8'))


def foreground(path):
    with Image.open(path) as src:
        rgba = np.asarray(ImageOps.exif_transpose(src).convert('RGBA'))
    rgb, alpha = rgba[:, :, :3], rgba[:, :, 3]
    method = 'alpha'
    if alpha.min() < 128:
        mask = alpha >= 128
    else:
        method = 'estimated border RGB (verify mask manually)'
        border = np.concatenate((rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]))
        bg = np.median(border, axis=0).astype(np.float32)
        if np.percentile(np.linalg.norm(border - bg, axis=1), 85) > 35:
            raise ValueError(f'Complex background: supply a transparent or plain-background image: {path}')
        mask = np.linalg.norm(rgb - bg, axis=2) > 32
    x, y, w, h = cv2.boundingRect(mask.astype('uint8'))
    if mask.sum() < 32 or min(w, h) < 3:
        raise ValueError(f'Empty or tiny foreground: {path}')
    meta = dict(mask=method, bboxXYWH=[x, y, w, h], sizeWH=[mask.shape[1], mask.shape[0]],
                touchesBorder=min(x, y, mask.shape[1]-x-w, mask.shape[0]-y-h) == 0)
    return rgb, mask, meta


def frame(data, scale, dx, dy):
    rgb, mask, _ = data
    matrix = np.array([[scale, 0, dx], [0, scale, dy]])
    # Premultiply before resampling so transparent background RGB cannot bleed into diagnostics.
    def warp(arr):
        return cv2.warpAffine(arr, matrix, (SIZE, SIZE))
    weight = warp(mask.astype(np.float32))
    image = warp(rgb * mask[:, :, None].astype(np.float32)) / np.maximum(weight[:, :, None], 1e-6)
    normalized = weight >= 0.5
    if not normalized.any():
        raise ValueError('Foreground vanished at diagnostic resolution; verify the mask and framing')
    return image, normalized


def centered(data):
    x, y, w, h = data[2]['bboxXYWH']
    scale = SIZE * 0.86 / max(w, h)
    return [scale, (SIZE-1)/2 - scale*(x+(w-1)/2), (SIZE-1)/2 - scale*(y+(h-1)/2)]


def compare(ref, data, camera):
    fit = centered(data)
    rgb, mask = frame(data, *fit)
    target, goal = ref
    common = goal & mask
    iou = float(common.sum() / (goal | mask).sum())
    diag = dict(camera=camera, foreground=data[2], scaleDxDy=fit, silhouetteIoU=iou,
                missingFraction=float((goal & ~mask).sum() / goal.sum()),
                extraFraction=float((mask & ~goal).sum() / max(1, mask.sum())))
    lab = [cv2.cvtColor(img / 255, cv2.COLOR_RGB2LAB) for img in (target, rgb)]
    diff = lab[1] - lab[0]
    chroma = np.linalg.norm(diff[:, :, 1:], axis=2)
    light = diff[:, :, 0]
    if common.sum() >= 32:
        def appearance(img):
            luma = img[:, :, 0]
            texture = abs(luma - cv2.GaussianBlur(luma, (0, 0), 2))
            inside = cv2.erode(common.astype('uint8'), np.ones((9, 9), 'uint8')).astype(bool)
            return dict(meanL=float(luma[common].mean()), contrastStdL=float(luma[common].std()),
                        brightFractionL90=float((luma[common] >= 90).mean()),
                        localDetailL=float(texture[inside].mean()) if inside.any() else None)
        # A global signed mean can hide a reversed key light. Compare matching pixels per region.
        half = SIZE // 2
        regions = {}
        for name, y, x in [('topLeft', 0, 0), ('topRight', 0, half),
                           ('bottomLeft', half, 0), ('bottomRight', half, half)]:
            roi = np.s_[y:y+half, x:x+half]
            overlap = common[roi]
            if overlap.sum() >= 32:
                regions[name] = dict(overlapPixels=int(overlap.sum()),
                                     meanSignedDeltaL=float(light[roi][overlap].mean()),
                                     meanChromaPlaneDistance=float(chroma[roi][overlap].mean()))
        diag.update(regions=regions, meanDeltaE76=float(np.linalg.norm(diff[common], axis=1).mean()),
                    meanChromaPlaneDistance=float(chroma[common].mean()), meanSignedDeltaL=float(light[common].mean()),
                    meanAbsDeltaL=float(abs(light[common]).mean()), reference=appearance(lab[0]), render=appearance(lab[1]))
    # Prefer silhouette; use overlap color to disambiguate opposite views with near-identical outlines.
    diag['fitRank'] = iou * (1 - 0.15 * min(1, diag.get('meanDeltaE76', 100) / 100))
    return diag, (rgb, mask, chroma, light)


def source_framing(out, source, ref_fit, best):
    # Undo the reference normalization to reproduce the wired image's original composition.
    scale, dx, dy = best['scaleDxDy']
    rs, rx, ry = ref_fit
    transform = [scale / rs, (dx - rx) / rs, (dy - ry) / rs]
    best['renderToSourceScaleDxDy'] = transform
    s, x, y = transform
    with Image.open(best['camera']['path']) as src:
        im = ImageOps.exif_transpose(src).convert('RGBA')
    if best['foreground']['mask'] != 'alpha':
        # An opaque image's rectangular backdrop is not part of the aligned subject.
        _, mask, _ = foreground(best['camera']['path'])
        im.putalpha(Image.fromarray(mask.astype('uint8') * 255))
    # PIL transforms operate on pixel corners, whereas OpenCV uses pixel centers.
    inverse = (1/s, 0, 0.5-(x+0.5)/s, 0, 1/s, 0.5-(y+0.5)/s)
    im.transform(tuple(source['sizeWH']), Image.Transform.AFFINE, inverse,
                 resample=Image.Resampling.BICUBIC).save(out)


def board(out, ref, best, maps):
    rgb, mask, chroma, light = maps
    target, goal = ref
    common = goal & mask
    def cut(image, valid):
        return np.where(valid[:, :, None], image, 42).astype('uint8')
    shape = np.zeros_like(rgb)
    shape[common], shape[goal & ~mask], shape[mask & ~goal] = 130, (255, 60, 65), (30, 215, 255)
    color = np.stack([chroma * 6, chroma * 3, chroma * 0], axis=2).clip(0, 255)
    luminance = np.stack([light * 6, abs(light), -light * 6], axis=2).clip(0, 255)
    images = [cut(target, goal), cut(rgb, mask), shape.astype('uint8'), cut(color, common), cut(luminance, common)]
    labels = ['Wired source', 'Selected render', f"IoU {best['silhouetteIoU']:.3f} | red missing, cyan extra",
              'Lab a/b distance | orange = larger', 'L* delta | red brighter, blue darker']
    canvas = Image.new('RGB', (SIZE*5, SIZE+72), '#16191d')
    draw = ImageDraw.Draw(canvas)
    for i, (image, label) in enumerate(zip(images, labels)):
        canvas.paste(Image.fromarray(image), (i*SIZE, 34))
        draw.text((i*SIZE+12, 9), label, fill='white')
    draw.text((12, SIZE+46), 'Visible projection only. Color and light maps use overlap only. Check mask, framing and viewpoint before attributing defects. Hidden surfaces: UNKNOWN.', fill='white')
    canvas.save(out)


def main():
    parser = argparse.ArgumentParser(prog='node scripts/assembly-review.mjs', description='Read-only final assembly review. Default: export the wired assembly with Blender. Requires Python with Pillow, OpenCV and NumPy.')
    parser.add_argument('project', type=Path)
    parser.add_argument('workDir', type=Path)
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument('--mesh', type=Path, help='already assembled GLB or FBX')
    inputs.add_argument('--candidate', type=Path, action='append', help='existing render (repeat per camera); bypass Blender')
    parser.add_argument('--assembly-node')
    parser.add_argument('--source-node')
    parser.add_argument('--blender', default=os.environ.get('BLENDER', 'blender'))
    args = parser.parse_args()
    assembly, source, name, raw = reference(args)
    data = foreground(io.BytesIO(raw))
    ref_fit = centered(data)
    ref = frame(data, *ref_fit)
    args.workDir.mkdir(parents=True, exist_ok=True)
    out = Path(tempfile.mkdtemp(prefix='assembly-review-', dir=args.workDir.resolve()))
    mesh, views = candidates(args, out, assembly)
    ranking, best, maps = [], None, None
    rejected = []
    for view in views:
        # Edge-on projections of thin assemblies can be empty even in a valid sweep.
        try:
            diag, images = compare(ref, foreground(view['path']), view)
        except ValueError as exc:
            rejected.append(dict(camera=view, reason=str(exc)))
            continue
        ranking.append(diag)
        if best is None or diag['fitRank'] > best['fitRank']:
            best, maps = diag, images
    if not ranking:
        raise ValueError('No usable camera views: ' + '; '.join(row['reason'] for row in rejected))
    ranking.sort(key=lambda item: item['fitRank'], reverse=True)
    board_path, report_path = out / 'board.png', out / 'review.json'
    board(board_path, ref, best, maps)
    # Preserve the uncropped canvas for a visual check against the inferred mask and framing.
    source_path = out / 'wired-source.png'
    with Image.open(io.BytesIO(raw)) as image:
        ImageOps.exif_transpose(image).convert('RGBA').save(source_path)
    aligned = out / 'render-in-source-frame.png'
    source_framing(aligned, data[2], ref_fit, best)
    warnings = []
    if rejected:
        warnings.append(f'{len(rejected)} unusable view(s); inspect rejectedViews in the report.')
    if not args.candidate:
        warnings.append('Discrete orthographic sweep only (30-degree yaw steps, 0/25-degree elevation); perspective and roll not fitted.')
    if args.candidate:
        warnings.append('External renders: camera and assembled model provenance unverified.')
    elif args.mesh:
        warnings.append('External mesh: verify that it corresponds to the selected assembly.')
    if len(ranking) == 1:
        warnings.append('Only one candidate; viewpoint not compared.')
    elif best['fitRank'] - ranking[1]['fitRank'] < 0.01:
        warnings.append('Near tie: inspect both leading candidate images before choosing the camera.')
    for label, meta in [('Source', data[2]), ('Render', best['foreground'])]:
        if meta['touchesBorder']:
            warnings.append(f'{label}: possible cropping; bbox alignment may be unreliable.')
        if meta['mask'] != 'alpha':
            warnings.append(f'{label}: inferred background; verify silhouette and interior openings.')
    if 'meanDeltaE76' not in best:
        warnings.append('Insufficient overlap to evaluate visible appearance.')
    result = dict(board=str(board_path), report=str(report_path), alignedRender=str(aligned), warnings=warnings,
                  assemblyNode=assembly, sourceNode=source, sourceImage=str(source_path),
                  mesh=mesh, selected=best, status='independent_visual_review_required', unseenSurfaces='unknown')
    report = dict(**result, source=dict(path=name, foreground=data[2], scaleDxDy=ref_fit), candidates=ranking,
                  rejectedViews=rejected, notes=[
                      'Each bbox centered and uniformly scaled to 86% of a 512px square; no mirroring, stretching or rotation. Check cropping and masks.',
                      'Rank = IoU * (1 - 0.15 * min(mean DeltaE76 / 100, 1)); not a quality score. Near ties imply uncertain angle.',
                      'renderToSourceScaleDxDy maps render pixel centers into the original source canvas. Inspect alignedRender for clipping.',
                      'Camera at -Y for yaw 0; positive toward +X. External renders: camera and model provenance unverified; compare original files.',
                      'Red missing / cyan extra relative to source / render area respectively. Check proportions, joins, occlusion and camera before editing geometry.',
                      'Overlap only (omitted below 32 pixels): Lab a/b distance flags palette/texture shifts. Compare localDetailL (mean absolute high-pass L*) and brightFractionL90 for detail and highlight changes.',
                      'Regions are quadrants of the aligned board, omitted below 32 overlap pixels. Opposite signed shifts can indicate directional lighting differences or local color errors.',
                      'Signed L* = render minus source. Check exposure, shadows and contrast. Lighting, color management and reflectance are confounded; no proof of material parameters or hidden geometry.'
                  ])
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf8')
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == '__main__' and 'cv2' in globals():
    try:
        main()
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        sys.exit(f'assembly-review: {error}')
