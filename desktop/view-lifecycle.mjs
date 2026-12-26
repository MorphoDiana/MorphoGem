/**
 * Pure lifecycle and layout helpers for Desktop `WebContentsView` tab switching
 * and the main-world Tripo `requestAnimationFrame` gate.
 */

export function boundsEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

/**
 * Computes bounds and visibility for toolbar, workbench, and tripo views.
 * Keeps off-screen views at full viewport dimensions so background DOM geometry
 * queries (such as `window.innerWidth` and `getBoundingClientRect()`) stay valid,
 * while toggling `visible` so Chromium drops DirectComposition compositing for
 * hidden WebGL views.
 */
export function computeViewLayout({ width, height, toolbarHeight = 34, activeTab = 'workbench' }) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const h = Math.max(0, Math.round(Number(height) || 0));
  const tbH = Math.max(1, Math.round(Number(toolbarHeight) || 34));
  const bodyH = Math.max(120, h - tbH);
  const onTripo = activeTab === 'tripo';

  return {
    toolbar: {
      visible: onTripo,
      bounds: { x: onTripo ? 0 : -30000, y: 0, width: w, height: tbH },
    },
    workbench: {
      visible: !onTripo,
      bounds: { x: onTripo ? -30000 : 0, y: 0, width: w, height: h },
    },
    tripo: {
      visible: onTripo,
      bounds: { x: onTripo ? 0 : -30000, y: tbH, width: w, height: bodyH },
    },
  };
}

/**
 * Determines whether the embedded Tripo view should be throttled and its rAF
 * render loop paused. Only suspends when inactive AND no RPC/UI automation
 * or initial page load is in progress.
 */
export function shouldSuspendTripo({
  activeTab = 'workbench',
  tripoRpcBusy = false,
  tripoActivityActive = false,
  tripoLoading = false,
} = {}) {
  return (
    activeTab !== 'tripo' &&
    !tripoRpcBusy &&
    !tripoActivityActive &&
    !tripoLoading
  );
}

/**
 * Idempotent main-world script that installs `window.__morphogemRafGate` around
 * `requestAnimationFrame` / `cancelAnimationFrame`. Queued handles start above
 * 0x40000000 so positive handle checks in 3D engines continue to hold.
 */
export const TRIPO_RAF_GATE_INSTALL_SCRIPT = `(() => {
  if (window.__morphogemRafGate) return;
  const origRaf = window.requestAnimationFrame.bind(window);
  const origCaf = window.cancelAnimationFrame.bind(window);
  const queued = new Map();
  let nextId = 0x40000000;
  let paused = false;

  window.requestAnimationFrame = function(cb) {
    if (!paused) return origRaf(cb);
    if (typeof cb !== 'function') return 0;
    const id = ++nextId;
    queued.set(id, cb);
    return id;
  };

  window.cancelAnimationFrame = function(id) {
    if (queued.delete(id)) return;
    return origCaf(id);
  };

  window.__morphogemRafGate = {
    setPaused(next) {
      const flag = Boolean(next);
      if (flag === paused) return;
      paused = flag;
      if (!paused && queued.size > 0) {
        const pending = [...queued.values()];
        queued.clear();
        for (const cb of pending) {
          try {
            origRaf(cb);
          } catch {
            // ignore broken third-party callback
          }
        }
      }
    },
    isPaused() {
      return paused;
    },
    pendingCount() {
      return queued.size;
    },
  };
})();`;

export function buildSetTripoRafPausedScript(paused) {
  return `${TRIPO_RAF_GATE_INSTALL_SCRIPT}\nwindow.__morphogemRafGate?.setPaused(${Boolean(paused)});`;
}
