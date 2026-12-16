import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  boundsEqual,
  computeViewLayout,
  shouldSuspendTripo,
  TRIPO_RAF_GATE_INSTALL_SCRIPT,
  buildSetTripoRafPausedScript,
} from '../desktop/view-lifecycle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('computeViewLayout toggles visibility and preserves off-screen dimensions for tripo_mcp', () => {
  const wbLayout = computeViewLayout({
    width: 1480,
    height: 940,
    toolbarHeight: 34,
    activeTab: 'workbench',
  });
  assert.equal(wbLayout.workbench.visible, true);
  assert.deepEqual(wbLayout.workbench.bounds, { x: 0, y: 0, width: 1480, height: 940 });
  assert.equal(wbLayout.toolbar.visible, false);
  assert.equal(wbLayout.toolbar.bounds.x, -30000);
  assert.equal(wbLayout.tripo.visible, false);
  assert.deepEqual(wbLayout.tripo.bounds, { x: -30000, y: 34, width: 1480, height: 906 });

  const tripoLayout = computeViewLayout({
    width: 1480,
    height: 940,
    toolbarHeight: 34,
    activeTab: 'tripo',
  });
  assert.equal(tripoLayout.tripo.visible, true);
  assert.deepEqual(tripoLayout.tripo.bounds, { x: 0, y: 34, width: 1480, height: 906 });
  assert.equal(tripoLayout.toolbar.visible, true);
  assert.deepEqual(tripoLayout.toolbar.bounds, { x: 0, y: 0, width: 1480, height: 34 });
  assert.equal(tripoLayout.workbench.visible, false);
  assert.deepEqual(tripoLayout.workbench.bounds, { x: -30000, y: 0, width: 1480, height: 940 });
});

test('boundsEqual compares x, y, width, height strictly', () => {
  const a = { x: 0, y: 34, width: 1200, height: 800 };
  assert.equal(boundsEqual(a, { x: 0, y: 34, width: 1200, height: 800 }), true);
  assert.equal(boundsEqual(a, { x: -30000, y: 34, width: 1200, height: 800 }), false);
  assert.equal(boundsEqual(a, { x: 0, y: 34, width: 1201, height: 800 }), false);
  assert.equal(boundsEqual(null, a), false);
});

test('shouldSuspendTripo only suspends when inactive and idle', () => {
  assert.equal(
    shouldSuspendTripo({ activeTab: 'workbench', tripoRpcBusy: false, tripoActivityActive: false, tripoLoading: false }),
    true
  );
  assert.equal(
    shouldSuspendTripo({ activeTab: 'tripo', tripoRpcBusy: false, tripoActivityActive: false, tripoLoading: false }),
    false
  );
  assert.equal(
    shouldSuspendTripo({ activeTab: 'workbench', tripoRpcBusy: true, tripoActivityActive: false, tripoLoading: false }),
    false
  );
  assert.equal(
    shouldSuspendTripo({ activeTab: 'workbench', tripoRpcBusy: false, tripoActivityActive: true, tripoLoading: false }),
    false
  );
  assert.equal(
    shouldSuspendTripo({ activeTab: 'workbench', tripoRpcBusy: false, tripoActivityActive: false, tripoLoading: true }),
    false
  );
});

test('TRIPO_RAF_GATE_INSTALL_SCRIPT pauses rAF cleanly, honors cancelAnimationFrame, and resumes in order', () => {
  const origScheduled = [];
  const origCancelled = [];
  let origNextId = 10;

  const sandbox = {
    window: null,
    Map,
    Set,
  };
  sandbox.window = sandbox;
  sandbox.requestAnimationFrame = cb => {
    const id = ++origNextId;
    origScheduled.push({ id, cb });
    return id;
  };
  sandbox.cancelAnimationFrame = id => {
    origCancelled.push(id);
  };

  vm.createContext(sandbox);
  vm.runInContext(TRIPO_RAF_GATE_INSTALL_SCRIPT, sandbox);
  assert.equal(sandbox.__morphogemRafGate.isPaused(), false);

  const ranOrder = [];
  const liveId = sandbox.requestAnimationFrame(() => ranOrder.push('live'));
  assert.equal(liveId, 11);
  assert.equal(origScheduled.length, 1);

  // Pause via helper script (must also remain idempotent)
  vm.runInContext(buildSetTripoRafPausedScript(true), sandbox);
  assert.equal(sandbox.__morphogemRafGate.isPaused(), true);

  const q1 = sandbox.requestAnimationFrame(() => ranOrder.push('q1'));
  const q2 = sandbox.requestAnimationFrame(() => ranOrder.push('q2-cancelled'));
  const q3 = sandbox.requestAnimationFrame(() => ranOrder.push('q3'));
  assert.ok(q1 > 0 && q2 > q1 && q3 > q2, 'queued rAF handles must be positive ascending integers');
  assert.equal(origScheduled.length, 1, 'paused rAF must not schedule native browser frames');
  assert.equal(sandbox.__morphogemRafGate.pendingCount(), 3);

  // Cancel queued callback before resume and cancel native live handle
  sandbox.cancelAnimationFrame(q2);
  sandbox.cancelAnimationFrame(liveId);
  assert.equal(sandbox.__morphogemRafGate.pendingCount(), 2);
  assert.deepEqual(origCancelled, [liveId]);

  // Resume: queued surviving callbacks must flush in insertion order
  vm.runInContext(buildSetTripoRafPausedScript(false), sandbox);
  assert.equal(sandbox.__morphogemRafGate.isPaused(), false);
  assert.equal(sandbox.__morphogemRafGate.pendingCount(), 0);
  assert.equal(origScheduled.length, 3);

  for (const item of origScheduled.slice(1)) {
    item.cb(16.6);
  }
  assert.deepEqual(ranOrder, ['q1', 'q3']);
});

test('Electron desktop & renderer anti-freeze architecture invariants', async () => {
  const [
    mainSrc,
    desktopPkgRaw,
    preloadTripoSrc,
    daemonSrc,
    canvasSrc,
    vpSrc,
    pmpSrc,
  ] = await Promise.all([
    fs.readFile(path.join(REPO_ROOT, 'desktop', 'main.mjs'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'desktop', 'package.json'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'desktop', 'preload-tripo.cjs'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'tripo_mcp', 'daemon.mjs'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'public', 'node-canvas.mjs'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'public', 'viewport-3d.mjs'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'public', 'part-model-preview.mjs'), 'utf8'),
  ]);

  // No global switch defeating per-view throttling
  assert.equal(mainSrc.includes('disable-renderer-backgrounding'), false);
  assert.equal(mainSrc.includes('disable-background-timer-throttling'), false);

  // setActiveTab must not tear down child views via removeChildView/addChildView
  const setActiveTabMatch = mainSrc.match(/function setActiveTab\(tab\)\s*\{[\s\S]*?\n\}/);
  assert.ok(setActiveTabMatch, 'setActiveTab function should exist');
  assert.equal(setActiveTabMatch[0].includes('removeChildView'), false);
  assert.equal(setActiveTabMatch[0].includes('addChildView'), false);

  // Packaged desktop build includes view-lifecycle.mjs
  const desktopPkg = JSON.parse(desktopPkgRaw);
  assert.ok(desktopPkg.build.files.includes('view-lifecycle.mjs'));

  // Preload installs main-world rAF gate; daemon exposes onRpcBusy
  assert.ok(preloadTripoSrc.includes('__morphogemRafGate'));
  assert.ok(daemonSrc.includes('onRpcBusy'));

  // Renderer protections
  assert.ok(canvasSrc.includes('createDocumentFragment'));
  assert.ok(canvasSrc.includes('pendingCanvasRender'));
  assert.ok(vpSrc.includes('webglcontextlost'));
  assert.ok(vpSrc.includes('setDesktopHidden'));
  assert.ok(pmpSrc.includes('webglcontextlost'));

  // Repository hygiene: no JP/KR characters or hardcoded personal drive paths in touched files
  const jpKrRe = /[\u3040-\u30ff\uac00-\ud7af]/;
  const hardDriveRe = /[A-Za-z]:\\+(MorphoGem|Model_Blender|AI_Tripo)/i;
  const lifecycleSrc = await fs.readFile(path.join(REPO_ROOT, 'desktop', 'view-lifecycle.mjs'), 'utf8');
  for (const [name, content] of [
    ['view-lifecycle.mjs', lifecycleSrc],
    ['main.mjs', mainSrc],
    ['preload-tripo.cjs', preloadTripoSrc],
    ['daemon.mjs', daemonSrc],
    ['node-canvas.mjs', canvasSrc],
    ['viewport-3d.mjs', vpSrc],
    ['part-model-preview.mjs', pmpSrc],
  ]) {
    assert.equal(jpKrRe.test(content), false, `${name} must not contain JP/KR characters`);
    assert.equal(hardDriveRe.test(content), false, `${name} must not contain hardcoded local paths`);
  }
});
