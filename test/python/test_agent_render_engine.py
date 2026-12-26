"""Cycles device selection must leave the material audit settings intact."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'atomic_blender_mcp'))
import lookdev_pipeline as pipeline


class AgentRenderEngineTests(unittest.TestCase):
    def select(self, available, *, platform='win32', agent=True, samples=12):
        devices = [SimpleNamespace(type=t, use=True) for t in available]
        prefs = SimpleNamespace(devices=devices, get_devices=lambda: None)
        addons = {'cycles': SimpleNamespace(preferences=prefs)}
        bpy = SimpleNamespace(context=SimpleNamespace(preferences=SimpleNamespace(addons=addons)))
        scene = SimpleNamespace(render=SimpleNamespace(), cycles=SimpleNamespace())
        with patch.object(pipeline, 'bpy', bpy), patch.object(sys, 'platform', platform):
            backend = pipeline._enable_fast_render_engine(
                scene, samples=samples, prefer_cycles=True, agent_snapshot=agent)
        self.assertEqual(scene.render.engine, 'CYCLES')
        settings = scene.cycles
        self.assertEqual(settings.samples, max(12, samples))
        self.assertTrue(settings.use_adaptive_sampling)
        self.assertEqual(settings.adaptive_threshold, .03)
        self.assertTrue(settings.use_denoising)
        self.assertEqual((settings.max_bounces, settings.diffuse_bounces, settings.glossy_bounces), (6, 3, 3))
        if backend == 'CYCLES_CPU':
            self.assertEqual(settings.device, 'CPU')
        else:
            self.assertEqual(settings.device, 'GPU')
            self.assertEqual(backend, 'CYCLES_' + prefs.compute_device_type)
            self.assertEqual([d.type for d in devices if d.use], [t for t in available if t == backend[7:]])
        return backend

    def test_isolated_windows_agent_prefers_cuda_and_keeps_fallbacks(self):
        self.assertEqual(self.select(['CPU', 'OPTIX', 'CUDA', 'CUDA']), 'CYCLES_CUDA')
        self.assertEqual(self.select(['CPU', 'CUDA'], samples=48), 'CYCLES_CUDA')
        self.assertEqual(self.select(['CPU', 'OPTIX'], samples=1), 'CYCLES_OPTIX')
        self.assertEqual(self.select(['CPU']), 'CYCLES_CPU')

    def test_other_renderers_keep_their_device_order(self):
        devices = ['CUDA', 'OPTIX', 'CPU']
        self.assertEqual(self.select(devices, agent=False), 'CYCLES_OPTIX')
        self.assertEqual(self.select(devices, platform='linux'), 'CYCLES_OPTIX')

    def test_offload_requires_active_oidn_support_and_keeps_existing_overrides(self):
        prefs = SimpleNamespace()
        addons = {'cycles': SimpleNamespace(preferences=prefs)}
        bpy = SimpleNamespace(context=SimpleNamespace(preferences=SimpleNamespace(addons=addons)))
        scene = SimpleNamespace(cycles=SimpleNamespace(denoiser='OPENIMAGEDENOISE', denoising_use_gpu=False))
        with patch.object(pipeline, 'bpy', bpy):
            self.assertFalse(pipeline._can_offload_oidn(scene))
            prefs.has_oidn_gpu_devices = lambda: False
            self.assertFalse(pipeline._can_offload_oidn(scene))
            prefs.has_oidn_gpu_devices = lambda: True
            self.assertTrue(pipeline._can_offload_oidn(scene))
            scene.cycles.denoising_use_gpu = True
            self.assertFalse(pipeline._can_offload_oidn(scene))
            scene.cycles.denoising_use_gpu = False
            scene.cycles.denoiser = 'OPTIX'
            self.assertFalse(pipeline._can_offload_oidn(scene))


if __name__ == '__main__':
    unittest.main()
