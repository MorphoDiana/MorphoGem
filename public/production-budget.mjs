// Shared by the start dialog and the host. A single authorization applies to one new task only.
import {deliveryModes} from './agent-model-settings.mjs';

export const productionDefaults = {jobs:256, minutes:180, usd:0, tripo:0};
export const imageAttemptMicros=500000;

// Omitted fields identify legacy clients using the shared fee allowance.
// The new dialog sends both fields, including an explicit zero for CLI only.
export function imageBudgetMicros({imageUsd,imageApiAuthorized}={}) {
  if (imageUsd===undefined && imageApiAuthorized===undefined) return 0;
  if (!Number.isFinite(imageUsd) || imageUsd<0 || imageUsd>1000000 ||
      Math.round(imageUsd*100)/100!==imageUsd || imageApiAuthorized!==(imageUsd>0)) return null;
  const micros=Math.round(imageUsd*1e6);
  return micros && micros<imageAttemptMicros ? null : micros;
}

// A task-local routing override must be applied equally at creation and on every disk check.
export function productionSettings(settings,localOnly,deliveryMode=settings?.deliveryMode) {
  let result=settings;
  if (deliveryMode===null) {
    result={...settings};
    delete result.deliveryMode;
  } else if (deliveryMode!==undefined) {
    if (!deliveryModes.includes(deliveryMode)) throw Error('deliveryMode: 无效交付模式 / Invalid delivery mode');
    result={...settings,deliveryMode};
  }
  return localOnly || deliveryMode==='assembled_clay'
    ? {...result,localModelingOnly:true,hardSurfaceColoring:'blender'} : result;
}

export function productionBudget(values) {
  const {jobs,minutes,usd,tripo,tokenBudgetCheck,deliveryMode}=values ?? {};
  const images=imageBudgetMicros(values??{});
  const integer=(n,min,max)=>Number.isSafeInteger(n) && n>=min && n<=max;
  if ((deliveryMode!==undefined && !deliveryModes.includes(deliveryMode)) ||
      (deliveryMode==='assembled_clay' && tripo!==0) ||
      (tokenBudgetCheck!==undefined && typeof tokenBudgetCheck!=='boolean') ||
      !integer(jobs,1,4096) || !integer(minutes,1,1440) || !integer(tripo,0,4096) ||
      !Number.isFinite(usd) || usd<0 || usd>1000000 || Math.round(usd*100)/100!==usd ||
      images===null || Math.round(usd*1e6)+images>1e12) return null;
  return {
    maxJobs:jobs,maxActiveMs:minutes*60000,maxCostMicros:Math.round(usd*1e6),maxTripoCalls:tripo,
    maxAttemptsPerStage:5,maxParallel:8,maxDecisionTurns:Math.min(128,Math.max(12,jobs)),
    maxModelRequests:Math.min(65536,jobs*8+32),maxToolCalls:Math.min(65536,jobs*12+64),
    maxImages:Math.min(4096,jobs*12+64),maxTokens:Math.min(100000000,(jobs+8)*262144),
  };
}

// Per-stage production plus audit, including the final assembly and delivery checkpoints.
// Image targets are distinct from the image counter, which also includes review inputs.
export const wholeViewOrder=Object.freeze(['front','left','top','back','right']);
export function estimateProduction(stages,verify,extraStages=0,wholeRoles=wholeViewOrder) {
  const imageStages=stages.filter(k=>['part_design','part_views','whole_views'].includes(k));
  return {
    jobs:(stages.length+extraStages)*(verify?2:1),
    imageStages:imageStages.length,
    images:imageStages.reduce((n,k)=>n+(k==='part_design'?1:k==='whole_views'?wholeRoles.length:4),0),
    finishingStages:extraStages,
  };
}
