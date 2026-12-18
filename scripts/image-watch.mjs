import {closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync} from 'node:fs';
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

// Only a new or empty per-run log can provide evidence for this watch.
function freshRetryLog(path) {
  if (!path) return false;
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size === 0;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

const generateRetry = /^I\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ retry\.go:\d+\] CallWithRetry: attempt \d+ failed \(request failed: Post "https:\/\/[\w.-]+\/v1internal:generateContent": context deadline exceeded \(timed out after 10m0s\)\), retrying in \d+(?:\.\d+)?(?:ms|s|m)$/;

function hasGenerateRetry(path) {
  try {
    if (!lstatSync(path).isFile()) return false;
    const fd = openSync(path, 'r');
    try {
      const {size} = fstatSync(fd);
      const tail = Buffer.alloc(Math.min(size, 64 * 1024));
      const count = readSync(fd, tail, 0, tail.length, size - tail.length);
      return tail.toString('utf8', 0, count).split(/\r?\n/).some(line => generateRetry.test(line));
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing or locked logs are not evidence. Never surface log contents.
    return false;
  }
}

export function watchImageOutput({dir, timeoutMs = 12 * 60 * 1000, onTimeout, onProgress, intervalMs = 5000,
  retryLogPath, retryGraceMs = 11 * 60 * 1000, onRetryGrace}) {
  let previous = imageSizes(dir, new Map());
  let canExtend = retryGraceMs > 0 && freshRetryLog(retryLogPath);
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
      canExtend = false;
      deadline = Date.now() + timeoutMs;
      onProgress?.(name);
      if (stopped) return;
    }
    previous = current;
    if (Date.now() >= deadline) {
      if (canExtend && hasGenerateRetry(retryLogPath)) {
        canExtend = false;
        deadline = Date.now() + retryGraceMs;
        onRetryGrace?.();
        if (!stopped) schedule();
        return;
      }
      stop();
      onTimeout();
      return;
    }
    schedule();
  }

  schedule();
  return stop;
}
