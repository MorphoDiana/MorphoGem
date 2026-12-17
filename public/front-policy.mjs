// Front structure is a weakest-region decision, not a proxy for matching colors.
export const frontRegions = ['upper','middle','lower'];
export function frontChecksTemplate() {
  return {orthographic:null, regions:Object.fromEntries(frontRegions.map(key=>[key,{
    source:'', candidate:'', fidelity:null, counts:[],
  }]))};
}

export function verifyFrontStructure({checks, geometry, evidence, defects, threshold, style}) {
  const finite = (n,label) => {
    if (!Number.isFinite(n) || n<0 || n>100) throw Error(`Missing or invalid frontChecks.${label} / 请提供完整局部审核`);
    return n;
  };
  const ortho = finite(checks?.orthographic,'orthographic');
  let cap = Math.min(style.structure, ortho);
  const issues = [];
  function issue(code,cause) {
    issues.push({code,view:'front',severity:1,cause,fixAction:'Compare this region with the original before retrying. / 请对照原画复核该局部。'});
  }
  if (geometry?.blocking || Number.isFinite(geometry?.structureCap)) {
    cap = Math.min(cap,geometry.structureCap ?? 84);
    if (geometry.blocking) issue('FRONT_PROJECTION', (geometry.reasons || []).join(', '));
  }
  const regions = {};
  for (const key of frontRegions) {
    const region=checks?.regions?.[key];
    if (![region?.source,region?.candidate].every(s => typeof s==='string' && s.trim()) || !Array.isArray(region.counts)) {
      throw Error(`Missing frontChecks.regions.${key} / 逐区域记录原画与候选证据`);
    }
    const fidelity=finite(region.fidelity,`regions.${key}.fidelity`);
    cap=Math.min(cap,fidelity);
    const counts=region.counts.map(c=>{
      if (!c || typeof c.label!=='string' || !c.label.trim() || ![c.source,c.candidate].every(n=>Number.isSafeInteger(n) && n>=0)) {
        throw Error(`Invalid frontChecks.regions.${key}.counts`);
      }
      if (c.source!==c.candidate) issue('FRONT_COUNT_MISMATCH',`${key}: ${c.label.slice(0,80)} ${c.source} → ${c.candidate}`);
      return {label:c.label.slice(0,80),source:c.source,candidate:c.candidate};
    });
    regions[key]={source:region.source.trim().slice(0,400),candidate:region.candidate.trim().slice(0,400),fidelity,counts};
  }
  if (geometry?.upperHoles?.count && !['intentional','damaged','uncertain'].includes(checks.upperOpenings)) {
    throw Error('Missing frontChecks.upperOpenings / 请核对上部镂空是否为误抠');
  }
  if (checks.upperOpenings==='damaged' || checks.upperOpenings==='uncertain') issue('FRONT_ALPHA_REVIEW','Check upper cutouts / 上部透明缺口需复核');
  if (hasCountConflict(evidence)) issue('FRONT_COUNT_MISMATCH','Conflicting visible counts in evidence / 文字证据中的可见数量矛盾');
  if (defects.some(d=>/^(MISSING_PART|EXTRA_PART|COUNT_MISMATCH|DESIGN_DRIFT|NON_ORTHO_PERSPECTIVE|FRONT_ALPHA_DAMAGE)$/i.test(d?.code))) {
    issue('FRONT_STRUCTURE_CONFLICT','Explicit structural defect / 已报告可见结构错误');
  }
  if (issues.length) cap=Math.min(cap,84);
  if (cap < threshold) issue('FRONT_REGION_FLOOR',`structure=${cap} < ${threshold}`);
  const adjusted = {...style,structure:cap,passed:style.passed && !issues.length,failures:[...style.failures,...issues],
    angles:{front:{...style.angles.front,passed:style.angles.front.passed && !issues.length,
      scores:{...style.angles.front.scores,structure:cap}}}};
  return {style:adjusted,checks:{orthographic:ortho,regions,upperOpenings:checks.upperOpenings},rawStructure:style.structure};
}

// Reject explicit paired count contradictions even if the defect array was left empty.
// Do not compare unrelated numbers (dimensions, percentages, unseen components).
export function hasCountConflict(text='') {
  const value = String(text).normalize('NFKC');
  const pairs = [
    /(?:绘为|画为|画成|绘成|显示为|正面[为有]|正视图[为有]|候选[为有])\s*(?:\d+排)?(\d+)\s*(枚|个|座|门|根|条|件|支|管)[(,; ]{1,3}(?:原画|原图|参考图)[^。,;()\d]{0,15}?(?:单排|\d+排)?(\d+)\s*\2/gu,
    /(?:原画|原图|参考图)(?:中|上)?[为有]?\s*(\d+)\s*(枚|个|座|门|根|条|件|支|管)[,; ]{1,3}(?:候选|正面|正视图)(?:中|上)?[为有]?\s*(\d+)\s*\2/gu,
    /(?:source|reference|original|candidate|front)\s+(?:has|shows)\s+(\d+)\s+([a-z]+)\s*[,;(]\s*(?:source|reference|original|candidate|front)\s+(?:has|shows)\s+(\d+)\s+\2\b/gi,
  ];
  return pairs.some(pattern=>Array.from(value.matchAll(pattern)).some(m=>Number(m[1])!==Number(m[3])));
}
