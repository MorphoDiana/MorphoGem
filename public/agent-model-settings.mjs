// Project-scoped Blender Agent settings. Null means automatic, not a zero budget.
export const defaultConcurrency = 4;
// [min, max, default]; only targets without a default allow null (automatic).
export const limits = {
  parts:[1,64], concurrency:[1,8,defaultConcurrency], faces:[100,2000000], lowFaces:[20,1000000],
  clayThreshold:[1,100,90], coloringThreshold:[1,100,90], materialThreshold:[1,100,90],
  maxIterations:[1,20,5],
};

export function modelSettings(params = {}) {
  const result = {};
  for (const [key,[min,max,fallback=null]] of Object.entries(limits)) {
    const n = params[key] === undefined ? fallback : params[key];
    if ((n !== null || fallback !== null) && (!Number.isInteger(n) || n < min || n > max)) {
      throw Error(`${key}: 请输入整数 / Expected integer ${min}–${max}`);
    }
    result[key] = n;
  }
  result.lowPoly = params.lowPoly === true;
  result.automatic = result.lowPoly && params.automatic === true;
  if (result.lowPoly && result.faces && result.lowFaces >= result.faces) {
    throw Error('低模面数须少于高模 / Low-poly target must be below the high-poly target');
  }
  return result;
}

export function projectSettings(graph) {
  const nodes = graph.nodes.filter(n => n.type === 'agent_settings');
  if (nodes.length > 1) throw Error('只能有一个 Agent 配置节点 / Only one Agent settings node is allowed');
  return modelSettings(nodes[0]?.params);
}

export function highModels(graph) {
  return graph.nodes.flatMap(n => n.type === 'model_preview' && n.data?.agentAsset?.id ?
    (n.data.candidates || []).filter(c => c.stage === 'final' && c.checkpointId && !c.partId)
      .map(c => ({nodeId:n.id, candidate:c})) : []);
}
