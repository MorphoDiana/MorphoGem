// MorphoGem 2.5D Damped-Spring Physics Solver (pure ESM, zero DOM deps)
// Semi-implicit Euler integration on fixed substeps keeps hair/ears/accessories stable across FPS fluctuations.

const SUBSTEP = 1 / 120;
const MAX_DT = 1 / 15;

export class PhysicsSolver {
  constructor(rules = []) {
    this._rules = [];
    this._states = new Map();
    if (Array.isArray(rules) && rules.length) {
      this.setRules(rules);
    }
  }

  setRules(rules) {
    this._rules = Array.isArray(rules) ? rules : [];
    const validIds = new Set(this._rules.map(r => r.id));
    for (const id of [...this._states.keys()]) {
      if (!validIds.has(id)) this._states.delete(id);
    }
  }

  reset() {
    this._states.clear();
  }

  /**
   * Advance all springs by `dt` seconds using current parameter values.
   * Returns a map of outputParam -> additive offset (multiple rules sharing outputParam accumulate).
   */
  step(dt, values = {}) {
    const outputs = {};
    if (!this._rules.length) return outputs;

    const clampedDt = Number.isFinite(dt) ? Math.min(Math.max(dt, 0), MAX_DT) : 0;
    const steps = clampedDt > 0 ? Math.ceil(clampedDt / SUBSTEP) : 0;
    const h = steps > 0 ? clampedDt / steps : 0;

    for (const rule of this._rules) {
      if (!rule || !rule.outputParam) continue;
      let target = 0;
      for (const inp of rule.inputParams || []) {
        const val = Number(values[inp.param] ?? 0);
        const w = Number(inp.weight ?? 0);
        if (Number.isFinite(val) && Number.isFinite(w)) {
          target += val * w;
        }
      }
      const scale = Number.isFinite(rule.scale) ? rule.scale : 1;
      target *= scale;

      const ruleKey = rule.id || rule.outputParam;
      let st = this._states.get(ruleKey);
      if (!st) {
        // Initialize at rest on target so initial load never kicks springs
        st = { position: target, velocity: 0 };
        this._states.set(ruleKey, st);
      }

      const stiffness = Math.max(0.1, Number.isFinite(rule.stiffness) ? rule.stiffness : 30);
      const damping = Math.max(0.05, Number.isFinite(rule.damping) ? rule.damping : 4);
      const minVal = Number.isFinite(rule.min) ? rule.min : -1;
      const maxVal = Number.isFinite(rule.max) ? rule.max : 1;

      for (let i = 0; i < steps; i++) {
        const accel = stiffness * (target - st.position) - damping * st.velocity;
        st.velocity += accel * h;
        st.position += st.velocity * h;
        // Numerical safeguard against extreme rule configs
        if (!Number.isFinite(st.position) || !Number.isFinite(st.velocity)) {
          st.position = target;
          st.velocity = 0;
          break;
        }
      }

      const clampedPos = Math.min(maxVal, Math.max(minVal, st.position));
      outputs[rule.outputParam] = (outputs[rule.outputParam] ?? 0) + clampedPos;
    }

    return outputs;
  }
}
