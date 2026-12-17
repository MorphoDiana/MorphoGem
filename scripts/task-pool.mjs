// The outer project run owns cancellation. Never release it while sibling
// processes are still producing outputs, including after a failed subtask.
export async function boundedTasks(tasks, limit, execute, assertCurrent = () => {}) {
  if (!Number.isInteger(limit) || limit < 1) throw Error('Invalid pool limit');
  const results = new Array(tasks.length);
  let next = 0, failure;
  async function worker() {
    try {
      while (!failure && next < tasks.length) {
        assertCurrent();
        const index = next++;
        results[index] = await execute(tasks[index], index);
      }
    } catch (err) { failure ??= err || Error('Worker failed'); }
  }
  await Promise.all(Array.from({length:Math.min(limit,tasks.length)},worker));
  assertCurrent();
  if (failure) throw failure;
  return results;
}

// The same branch can move from rendering to visual review without tying up
// its Blender slot for the lifetime of the model call.
export function resourceGate(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw Error('Invalid resource limit');
  const waiting = [];
  let available = limit;
  return async function acquire(task) {
    if (available > 0) available--;
    else await new Promise(resolve => waiting.push(resolve));
    try { return await task(); }
    finally {
      if (waiting.length) waiting.shift()();
      else available++;
    }
  };
}

export function capacityController(now = Date.now) {
  let until = 0, cap = Infinity;
  return {
    limit(settings) {
      if (!settings.enabled) return 1;
      return settings.adaptive && now() < until ? Math.min(cap,settings.image) : settings.image;
    },
    reduce(settings) {
      if (!settings.adaptive || !settings.enabled) return settings.image;
      cap = Math.max(1, Math.floor(this.limit(settings)/2));
      until = now() + 15*60*1000;
      return cap;
    },
  };
}
