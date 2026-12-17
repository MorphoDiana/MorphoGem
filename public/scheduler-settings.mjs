const defaults = {enabled:true, image:2, audit:2, blender:1, local:4, flow:1, adaptive:true, resume:true};
export const schedulerLimits = Object.freeze({image:5, audit:5, blender:3, local:8, flow:1});

function valid(key, value) {
  if (Object.hasOwn(schedulerLimits, key)) {
    return Number.isInteger(value) && value >= 1 && value <= schedulerLimits[key];
  }
  return typeof value === 'boolean';
}

// Read old or damaged settings defensively, but never silently accept an invalid update.
export function schedulerSettings(raw = {}) {
  const result = {...defaults};
  for (const key of Object.keys(defaults)) {
    const value = raw?.scheduler?.[key];
    if (valid(key, value)) result[key] = value;
  }
  return result;
}

export function schedulerSettingsPatch(body, current = {}) {
  if (!Object.hasOwn(body, 'scheduler')) return {};
  const update = body.scheduler;
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new Error('调度设置必须是对象 / Scheduler settings must be an object');
  }
  const scheduler = schedulerSettings(current);
  for (const [key, value] of Object.entries(update)) {
    if (!Object.hasOwn(defaults, key) || !valid(key, value)) {
      throw new Error(`调度设置无效 / Invalid scheduler setting: ${key}`);
    }
    scheduler[key] = value;
  }
  return {scheduler};
}
