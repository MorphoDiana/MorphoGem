import {readdirSync, lstatSync} from 'node:fs';
import {join} from 'node:path';

function imageSizes(dir, previous) {
  const sizes = new Map();
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    // The output directory may not exist yet. A failed read isn't progress.
    return error.code === 'ENOENT' ? sizes : previous;
  }
  for (const name of names) {
    if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
    try {
      const stat = lstatSync(join(dir, name));
      if (stat.isFile() && stat.size > 0) sizes.set(name, stat.size);
    } catch (error) {
      // Preserve the baseline if the writer temporarily locks a file.
      if (error.code !== 'ENOENT' && previous.has(name)) sizes.set(name, previous.get(name));
    }
  }
  return sizes;
}

export function watchImageOutput({dir, timeoutMs = 12 * 60 * 1000, onTimeout, onProgress, intervalMs = 5000}) {
  let previous = imageSizes(dir, new Map());
  let deadline = Date.now() + timeoutMs;
  let timer;
  let stopped = false;

  function stop() {
    stopped = true;
    clearTimeout(timer);
  }

  function schedule() {
    timer = setTimeout(poll, Math.min(intervalMs, deadline - Date.now()));
    timer.unref();
  }

  function poll() {
    if (stopped) return;
    // Scan at the deadline too, so a final write between polls isn't missed.
    const current = imageSizes(dir, previous);
    for (const [name, size] of current) {
      if (previous.get(name) === size) continue;
      deadline = Date.now() + timeoutMs;
      onProgress?.(name);
      if (stopped) return;
    }
    previous = current;
    if (Date.now() >= deadline) {
      stop();
      onTimeout();
      return;
    }
    schedule();
  }

  schedule();
  return stop;
}
