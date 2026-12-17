// Visual judgements and local measurements are distinct. A histogram cannot
// establish identity, and dissimilar faces need not share a histogram.
export const STYLE_FLOOR = 90;
const weights = {palette: 25, tone: 15, linework: 15, material: 15, detail: 15, artDirection: 15};
export const styleFields = ['structure', ...Object.keys(weights)];

export function styleTemplate(keys) {
  return Object.fromEntries(keys.map(k => [k, Object.fromEntries(styleFields.map(f => [f, null]))]));
}

export function evaluateStyle(keys, raw, metrics, {frontOnly = false} = {}) {
  const angles = {};
  const failures = [];
  for (const k of keys) {
    const scores = {};
    for (const f of styleFields) {
      const v = raw?.[k]?.[f];
      if (!Number.isFinite(v) || v < 0 || v > 100) throw Error(`Missing or invalid styleScores.${k}.${f} / 缺少 0–100 的画风分项`);
      scores[f] = v;
    }
    const m = metrics?.views?.[k];
    if (metrics && (!metrics.ok || !['inconclusive', 'compared'].includes(m?.status) ||
        (m.status === 'compared' && ![m.colorScore, m.styleScore].every(v => Number.isFinite(v) && v >= 0 && v <= 100)))) {
      throw Error(`Incomplete style metrics / 画风指标不完整: ${k}`);
    }
    const visual = Object.entries(weights).reduce((sum, [f, w]) => sum + scores[f] * w, 0) / 100;
    // Local statistics can reduce confidence for the front, never cancel a visual veto.
    const blend = (v, measured) => frontOnly && m?.status === 'compared' ? Math.min(v, 0.7 * v + 0.3 * measured) : v;
    const color = blend(scores.palette, m?.colorScore);
    const style = blend(visual, m?.styleScore);
    const issues = [];
    if (scores.structure < STYLE_FLOOR) issues.push('STRUCTURE_DRIFT');
    if (color < STYLE_FLOOR) issues.push('COLOR_DRIFT');
    if (style < STYLE_FLOOR || (frontOnly && m?.blocking === true)) issues.push('STYLE_DRIFT');
    for (const code of issues) failures.push({code, view:k, severity:1,
      cause:`${k}: structure=${scores.structure}, color=${color.toFixed(1)}, style=${style.toFixed(1)}. ${(m?.reasons || []).join('; ')}`,
      fixAction:'Match the same visible materials and landmarks to the source. / 对照原画同一部位恢复结构、配色、线条与材质。'});
    angles[k] = {scores, style: +style.toFixed(2), color: +color.toFixed(2), passed: !issues.length};
  }
  return {angles, failures, passed: !failures.length, threshold: STYLE_FLOOR,
    style:Math.min(...keys.map(k => angles[k].style)), color:Math.min(...keys.map(k => angles[k].color)),
    structure:Math.min(...keys.map(k => angles[k].scores.structure))};
}

export function stylePassed(report, keys) {
  return report?.passed === true && keys.every(k => {
    const a = report.angles?.[k];
    return a?.passed === true && [a.style, a.color, a.scores?.structure].every(v => Number.isFinite(v) && v >= STYLE_FLOOR && v <= 100);
  });
}
