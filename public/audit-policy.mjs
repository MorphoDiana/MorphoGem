// Visual evidence has its own floor: geometric self-consistency cannot compensate
// for a different design. Keep policy shared by the CLI and live graph gates.
const schemes = {
  split: {anti_hallucination: 30, topology_layout: 25, proportion_silhouette: 20, assembly_isolation: 15, style_albedo: 10},
  views: {cross_view_alignment: 30, mirror_orientation: 25, ortho_purity: 20, design_fidelity: 15, detail_albedo_consistency: 10},
  blueprint: {whole_model_consistency: 30, cross_view_alignment: 25, mirror_orientation: 15, design_fidelity: 15, ortho_purity: 10, detail_albedo_consistency: 5},
};

// Initial floors, not probabilities. Recalibrate against labelled examples.
const floors = {
  anti_hallucination: 80, topology_layout: 75, proportion_silhouette: 75, assembly_isolation: 75,
  design_fidelity: 80, whole_model_consistency: 80, cross_view_alignment: 75,
  mirror_orientation: 75, ortho_purity: 75,
};

export function visualEvidence(kind, raw) {
  const dimensionScores = {};
  const failures = [];
  let total = 0;
  for (const [key, weight] of Object.entries(schemes[kind])) {
    const v = raw?.[key];
    if (!Number.isFinite(v) || v < 0 || v > 100) throw Error(`Missing or invalid dimensionScores.${key} / 请完整填写 0–100 数值评分`);
    dimensionScores[key] = v;
    total += weight * v;
    if (v < floors[key]) failures.push({
      code: `LOW_${key.toUpperCase()}`, severity: 1, view: kind === 'split' ? 'candidate' : '',
      cause: `${key}: ${v} < ${floors[key]}`, fixAction: `Recheck ${key} against the connected reference. / 对照接线参考图复核 ${key}`,
    });
  }
  return {dimensionScores, score: total / 100, failures};
}

export function meetsVisualFloors(kind, raw) {
  return Object.keys(schemes[kind]).every(k => Number.isFinite(raw?.[k]) && raw[k] >= (floors[k] ?? 0) && raw[k] <= 100);
}

export function angleEvidence(keys, raw) {
  const observations = {};
  for (const k of keys) {
    const text = raw?.[k];
    if (typeof text !== 'string' || !text.trim()) throw Error(`Missing viewEvidence.${k} / 缺少该视角的原画比对证据`);
    observations[k] = text.trim().slice(0, 600);
  }
  return observations;
}
