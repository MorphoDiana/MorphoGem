const { webFrame } = require('electron');

try {
  if (navigator.webdriver) {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      get: () => false,
      configurable: true,
    });
  }
} catch {
  // ignore
}

try {
  // Install the main-world rAF pause gate before page 3D engines register render loops.
  webFrame?.executeJavaScript?.(`(() => {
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
            try { origRaf(cb); } catch {}
          }
        }
      },
      isPaused() { return paused; },
      pendingCount() { return queued.size; },
    };
  })()`, false);
} catch {
  // ignore — main process also installs via buildSetTripoRafPausedScript fallback
}
