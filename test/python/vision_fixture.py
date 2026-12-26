"""Run the real atlas worker from standalone Python or Blender tests."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch


@contextmanager
def vision_launch(coloring):
    worker = Path(coloring.__file__).with_name('agent_coloring_complete.py').resolve()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory).resolve()
        blender = coloring.bpy
        runner = subprocess
        if blender is None:
            # Model the desktop layout while using the test interpreter on any OS.
            import cv2
            import numpy
            sites = [str(Path(m.__file__).resolve().parents[1]) for m in (cv2, numpy)]
            blender = SimpleNamespace(app=SimpleNamespace(binary_path=root / 'blender.exe', version=(5, 2)))
            python = root / '5.2/python/bin/python.exe'
            python.parent.mkdir(parents=True)
            python.touch()

            def run(cmd, **kwargs):
                assert cmd[:5] == [str(python), '-I', '-S', '-B', str(launcher)]
                return subprocess.run([sys.executable, *cmd[1:]], **kwargs)

            runner = SimpleNamespace(run=run)
        else:
            version = '%d.%d' % blender.app.version[:2]
            python = Path(blender.app.binary_path).parent / version / 'python/bin/python.exe'
            abi = f'cp{sys.version_info.major}{sys.version_info.minor}-win_amd64'
            sites = [str(worker.parents[1] / 'resources/vision' / abi / 'site-packages')]

        launcher = root / 'complete.py'
        launcher.write_text(f'import runpy, sys\nsys.path[:0] = {sites!r}\n'
                            f'runpy.run_path({str(worker)!r}, run_name="__main__")\n', encoding='utf-8')
        config = dict(python=str(python), launcher=str(launcher))
        for name, path in [('python', python), ('launcher', launcher), ('completion', worker)]:
            config[name + 'Hash'] = hashlib.sha256(path.read_bytes()).hexdigest()
        with patch.dict(os.environ, TEMP=str(root), TMP=str(root), MORPHOGEM_VISION_LAUNCH=json.dumps(config)), \
             patch.object(coloring, 'bpy', blender), patch.object(coloring, 'subprocess', runner):
            yield
