"""Manual benchmark: python -B test/python/bench_whole_views.py"""
import hashlib
from pathlib import Path
import sys
import tempfile
from time import perf_counter
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from atomic_blender_mcp.agent_view_gate import evaluate_view_gate
from scripts.align_views import align_orthographic_views


def benchmark(root):
    rng = np.random.default_rng(177)
    raw = {}
    sizes = dict(front=(720, 600), left=(840, 600), top=(720, 840), back=(720, 600), right=(840, 600))
    for name, (w, h) in sizes.items():
        pixels = np.full((1024, 1024, 3), 255, dtype=np.uint8)
        pixels[92:92+h, 92:92+w] = rng.integers(45, 115, (h, w, 3), dtype=np.uint8)
        raw[name] = root / f'{name}.png'
        Image.fromarray(pixels).save(raw[name])

    def measure():
        start = perf_counter()
        aligned = align_orthographic_views(raw, root, prefix='aligned')
        mid = perf_counter()
        refs = {name: item['path'] for name, item in aligned.items()}
        for stage in ('preflight', 'checkpoint'):
            report = evaluate_view_gate(refs, root / stage, part_id='whole', whole_views=True)
            assert report['closure_verified'] and not report['needs_view_repair'], report
        end = perf_counter()
        return mid - start, end - mid, end - start

    with patch.object(Image, 'open', wraps=Image.open) as opened:
        measure()
        print('Image.open calls per warmup', opened.call_count)
    samples = np.array([measure() for _ in range(5)]) * 1000
    print('Median of 5 runs in ms (align, two gates, total)', np.median(samples, axis=0).round(1))
    digest = hashlib.sha256()
    for png in sorted(root.rglob('*.png')):
        if png not in raw.values():
            digest.update(png.read_bytes())
    print('Output PNGs SHA-256', digest.hexdigest())


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        benchmark(Path(tmp))
