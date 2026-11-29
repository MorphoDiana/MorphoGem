import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { snapshotDownloads, waitForCompletedDownload } from '../tripo_mcp/src/downloads.mjs';
import { createTripoDispatcher } from '../tripo_mcp/daemon.mjs';

test('waitForCompletedDownload fast-fails on startTimeoutMs when no download starts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-dl-fastfail-'));
  try {
    const baseline = await snapshotDownloads(dir);
    const t0 = Date.now();
    await assert.rejects(
      () => waitForCompletedDownload(baseline, { timeoutMs: 5000, startTimeoutMs: 140, pollMs: 30 }),
      /仍未检测到 Tripo 导出文件开始下载/,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `Expected fast-fail well before 5000ms timeoutMs, got ${elapsed}ms`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('waitForCompletedDownload ignores pre-existing stale .crdownload and completes past startTimeoutMs once active .crdownload appears', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-dl-progress-'));
  try {
    // Seed an old orphaned .crdownload from an hour ago so we verify it neither blocks completion nor fools start detection
    const staleCr = path.join(dir, 'orphaned_old.zip.crdownload');
    await fs.writeFile(staleCr, Buffer.from('stale'));
    const hourAgo = new Date(Date.now() - 3600_000);
    await fs.utimes(staleCr, hourAgo, hourAgo);

    const baseline = await snapshotDownloads(dir);

    // 1) With ONLY the stale .crdownload present, startTimeoutMs must still fast-fail
    await assert.rejects(
      () => waitForCompletedDownload(baseline, { timeoutMs: 3000, startTimeoutMs: 110, pollMs: 25 }),
      /仍未检测到 Tripo 导出文件开始下载/,
    );

    // 2) When an active .crdownload starts at 40ms (within startTimeoutMs=150ms) and finishes at 260ms (past startTimeoutMs=150ms),
    // waitForCompletedDownload must keep waiting up to timeoutMs and resolve cleanly even with staleCr still on disk!
    const baseline2 = await snapshotDownloads(dir);
    const activeCr = path.join(dir, 'smart_model.fbx.crdownload');
    const finalFbx = path.join(dir, 'smart_model.fbx');

    setTimeout(async () => {
      await fs.writeFile(activeCr, Buffer.from('partial-bytes'));
    }, 40);
    setTimeout(async () => {
      await fs.rename(activeCr, finalFbx);
    }, 260);

    const resolvedPath = await waitForCompletedDownload(baseline2, {
      timeoutMs: 4000,
      startTimeoutMs: 150,
      pollMs: 30,
    });
    assert.equal(resolvedPath, finalFbx);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('createTripoDispatcher forces 4k export resolution on raw Smart Mesh without retexture', async () => {
  const exportedCalls = [];
  const fakeController = {
    async generate() {
      return {
        creditsRemaining: 900,
        models: [{ modelId: '11111111-2222-3333-4444-555555555555' }],
      };
    },
    async exportModels(opts) {
      exportedCalls.push(opts);
      return { items: [{ fbx: 'C:/tmp/out.fbx', modelId: opts.modelIds[0] }] };
    },
  };
  const dispatch = createTripoDispatcher(fakeController);

  // Raw Smart Mesh (smartUV=false, retextureAfterGenerate=false) with leftover 8K param -> must request '4k'
  await dispatch('generate_and_export', {
    smartMesh: true,
    smartUV: false,
    retextureAfterGenerate: false,
    textureQuality: '8K',
    outputDir: 'C:/tmp/out',
  });
  assert.equal(exportedCalls[0].textureResolution, '4k');

  // HD Ultra Mesh with 8K -> preserves '8k'
  await dispatch('generate_and_export', {
    smartMesh: false,
    textureQuality: '8K',
    outputDir: 'C:/tmp/out2',
  });
  assert.equal(exportedCalls[1].textureResolution, '8k');
});
