"""Manual Windows benchmark. Set BLENDER and run python -B test/python/bench_agent_material.py --help."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve()
VIEWS = ('front', 'iso', 'iso_back', 'underside', 'back', 'left', 'right', 'top')


def blender_worker():
    """Generate only local inputs. Log boundaries alongside Blender's native Cycles timings."""
    def event(*args):
        print('MG_TIME', time.time_ns(), *args, flush=True)

    event('python')
    import bpy
    import numpy as np
    sys.path[:0] = [str(HERE.parent), str(HERE.parents[2] / 'atomic_blender_mcp')]
    import lookdev_pipeline as pipeline

    args = sys.argv[sys.argv.index('--') + 1:]
    if args[0] == 'fixture':
        from vision_fixture import vision_launch
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, .5))
        rgb = np.full((256, 256, 3), 255, dtype=np.uint8)
        rgb[32:224, 32:224] = (104, 136, 168)
        src = pipeline._save_rgb_u8(rgb, 'swatch.png')
        refs = dict.fromkeys(('front', 'back', 'left', 'right', 'top'), src)
        with vision_launch(pipeline.agent_coloring):
            pipeline.agent_coloring.project_atlas(
                [bpy.context.object], refs, 'T_Albedo_projected.png', 2048, pipeline.ORTHO_VIEW_DIRS,
                pipeline.project_norm_coords_to_view_uv, pipeline._load_rgba_u8, pipeline._save_rgb_u8)
        bpy.ops.export_scene.fbx(filepath=str(Path('model.fbx').resolve()), path_mode='COPY')
        return

    # Reproduce the original device order only. Keep Agent shaders, lighting,
    # camera positions and exports in both arms of the comparison.
    optix_first = '--optix-first' in args
    if optix_first:
        sys.argv.remove('--optix-first')

    def timed(name):
        fn = getattr(pipeline, name)

        def wrapper(*a, **kw):
            event('begin', name)
            if optix_first and name == '_enable_fast_render_engine':
                kw['agent_snapshot'] = False
            result = fn(*a, **kw)
            if name == '_enable_fast_render_engine':
                prefs = bpy.context.preferences.addons['cycles'].preferences
                event('backend', result, [(d.type, d.name) for d in prefs.devices if d.use])
            event('end', name)
            return result
        setattr(pipeline, name, wrapper)

    for name in ('apply_dual_scale_stylized_pbr', '_enable_fast_render_engine',
                 'setup_blender52_studio_lighting_and_compositor'):
        timed(name)
    bpy.app.handlers.render_pre.append(lambda scene: event('render', scene.render.filepath))
    bpy.app.handlers.render_write.append(lambda scene: event('write', scene.render.filepath))
    event('cli')
    pipeline._cli_main()


def run(blender, root, name, profile, args):
    out = root / name
    out.mkdir()
    profile.mkdir(exist_ok=True)
    env = {key: os.environ[key] for key in ('SystemRoot', 'WINDIR', 'SystemDrive', 'NUMBER_OF_PROCESSORS')
           if key in os.environ}
    env.update(dict.fromkeys(('HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA'), str(profile)))
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    env['PATH'] = str(Path(env['SystemRoot']) / 'System32')
    cmd = [blender, '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
           '--log', 'cycles,render', '--log-level', 'debug', '--python', HERE, '--', *args]
    with (out / 'cycles.log').open('wb') as log:
        start = time.time_ns()
        log.write(f'MG_TIME {start} spawn\n'.encode())
        log.flush()
        subprocess.run(cmd, env=env, cwd=out, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=360)
    if args[0] == 'fixture':
        return
    times = [round(((out / f'render_{v}.png').stat().st_mtime_ns - start) / 1e9, 3) for v in VIEWS]
    print(name, 'PNG seconds from spawn', times, flush=True)


def benchmark():
    import hashlib
    import numpy as np
    from PIL import Image
    parser = argparse.ArgumentParser(description='Isolated eight-view Agent material microbenchmark. Keeps logs in TEMP.')
    parser.add_argument('--parts', type=int, choices=(1, 2), default=2)
    parser.add_argument('--warm', action='store_true', help='repeat with the same temporary profile per part')
    parser.add_argument('--optix-first', action='store_true', help='use the legacy backend order for comparison')
    parser.add_argument('--compare', type=Path, help='previous benchmark output with matching parts and passes')
    args = parser.parse_args()
    blender = Path(os.environ['BLENDER']).resolve(strict=True)
    root = Path(tempfile.mkdtemp(prefix='mg-material-')).resolve()
    print(root, flush=True)
    run(blender, root, 'fixture', root / 'input-profile', ['fixture'])

    def render(i):
        name = f'{mode}-{i}'
        run(blender, root, name, root / f'profile-{i}', [
            '--mode', 'apply_material', '--fbx', root / 'fixture/model.fbx', '--stage', 'material',
            '--views', ','.join(VIEWS), '--out_dir', root / name, '--out_fbx', root / name / 'model.fbx',
            '--resolution', '1024', '--samples', '12', '--tex_size', '2048', '--agent_snapshot',
            *(['--optix-first'] if args.optix_first else [])])

    def pixels(file):
        with Image.open(file) as image:
            assert image.size == (1024, 1024) and image.mode == 'RGBA'
            return np.asarray(image)

    for mode in (['cold', 'warm'] if args.warm else ['cold']):
        with ThreadPoolExecutor(args.parts) as pool:
            list(pool.map(render, range(args.parts)))
        for i in range(args.parts):
            digest = hashlib.sha256()
            total = channels = largest = opaque_max = alpha_count = alpha_max = crossings = 0
            for view in VIEWS:
                rel = Path(f'{mode}-{i}') / f'render_{view}.png'
                image = pixels(root / rel)
                digest.update(image.tobytes())
                if args.compare:
                    reference = pixels(args.compare / rel)
                    diff = np.abs(image.astype(np.int16) - reference)
                    visible = (image[:, :, 3] | reference[:, :, 3]) > 0
                    rgb = diff[visible, :3]
                    opaque = (image[:, :, 3] == 255) & (reference[:, :, 3] == 255)
                    total += int(rgb.sum())
                    channels += rgb.size
                    largest = max(largest, rgb.max())
                    opaque_max = max(opaque_max, diff[opaque, :3].max(initial=0))
                    alpha_count += np.count_nonzero(diff[:, :, 3])
                    alpha_max = max(alpha_max, diff[:, :, 3].max())
                    crossings += np.count_nonzero((image[:, :, 3] >= 128) != (reference[:, :, 3] >= 128))
                    print(rel, 'visible RGB mean/max', rgb.mean(), rgb.max(),
                          'alpha changed/max', np.count_nonzero(diff[:, :, 3]), diff[:, :, 3].max())
            if args.compare:
                print(mode, i, '8 views RGB mean/max/opaque max', total / channels, largest, opaque_max,
                      'alpha changed/max/crossings at 128', alpha_count, alpha_max, crossings)
            print(mode, i, 'RGBA SHA-256', digest.hexdigest(), flush=True)


if __name__ == '__main__':
    if '--' in sys.argv:
        blender_worker()
    else:
        benchmark()
