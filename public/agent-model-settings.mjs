// Project-scoped Blender Agent settings. Null means automatic, not a zero budget.
export const defaultConcurrency = 4;
export const deliveryModes = Object.freeze(['assembled_clay', 'full']);
// Only resolve this default when starting a new task. Keep legacy graph snapshots intact.
export const defaultDeliveryMode = deliveryModes[0];
export const topologies = ['auto', 'quad'];
export const coloringEngines = ['tripo', 'blender'];
export const tripoQualities = ['high', 'smart'];
export const tripoTextureSizes = [4096, 8192];

const hybridOptions = {
  hardSurfaceColoring: coloringEngines,
  tripoQuality: tripoQualities,
  tripoTextureSize: tripoTextureSizes,
  tripoSmartUv: [true, false],
  tripoPbr: [true, false],
  tripoRemoveLighting: [false, true],
};
export const QUAD_MIN_PCT = 95;
export const isQuadTopology = s => s?.topology === 'quad';

export function validTopologyCounts(stats) {
  const {faces,quadFaces,triFaces,ngonFaces} = stats ?? {};
  return Number.isSafeInteger(faces) && faces >= 1 &&
    [quadFaces,triFaces,ngonFaces].every(n => Number.isSafeInteger(n) && n >= 0) &&
    quadFaces + triFaces + ngonFaces === faces;
}

// FBX geometry evidence uses snake_case. Receipts and stage reports use camelCase.
export function normalizeTopologyStats(raw) {
  if (!raw) return;
  const {faces,quadFaces,triFaces,ngonFaces,quadPct} = Object.hasOwn(raw,'total_faces')
    ? {faces:raw.total_faces,quadFaces:raw.quad_faces,triFaces:raw.tri_faces,ngonFaces:raw.ngon_faces,quadPct:raw.quad_pct}
    : raw;
  if (!validTopologyCounts({faces,quadFaces,triFaces,ngonFaces})) return;
  const pct = 100 * quadFaces / faces;
  // Python rounds to two decimals, with ties to even.
  const reported = Number.isFinite(quadPct) && quadPct >= 0 && quadPct <= 100 && Math.abs(quadPct-pct) <= .0050000001;
  return {faces,quadFaces,triFaces,ngonFaces,quadPct:reported ? quadPct : Math.round(pct*100)/100};
}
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
  if (params.topology != null && !topologies.includes(params.topology)) {
    throw Error('topology: 仅支持 auto 或 quad / Expected auto or quad');
  }
  if (isQuadTopology(params)) result.topology = 'quad';
  if (params.deliveryMode !== undefined) {
    if (!deliveryModes.includes(params.deliveryMode)) {
      throw Error('deliveryMode: 仅支持 assembled_clay 或 full / Expected assembled_clay or full');
    }
    result.deliveryMode = params.deliveryMode;
  }
  if (result.lowPoly && result.faces && result.lowFaces >= result.faces) {
    throw Error('低模面数须少于高模 / Low-poly target must be below the high-poly target');
  }
  for (const [key, choices] of Object.entries(hybridOptions)) {
    const value = params[key] === undefined ? choices[0] : params[key];
    if (!choices.includes(value)) {
      throw Error(`${key}: 仅支持以下值 / Expected one of ${choices.join(', ')}`);
    }
    result[key] = value;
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
