import {withProjectTransaction,checkWorkspaceVersion,assertActiveWorkspace} from '../server/server-project-tx.mjs';
import {resolveActiveBinding} from './agent-route.mjs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {unpackProject} from '../public/mgem-project.mjs';
import {highModels,isQuadTopology,modelSettings,projectSettings,QUAD_MIN_PCT} from '../public/agent-model-settings.mjs';
import {buildLowPoly,checkpoint,quadIssue} from './blender-agent.mjs';
import {publishAgentAsset} from './agent-projection.mjs';
import {modelAxes,placementAxes} from './master-schema.mjs';

export const quadPrompt = `Quad topology: ≥${QUAD_MIN_PCT}% quads, 0 N-gons. Use even segment counts for rings and bevels, ao.cap_ring_quads or quad_caps=True, ao.add_quad_sphere and ao.quadrangulate_bmesh. Clean up Boolean N-gons. Check receipt.json topologyStats against geometry/scene_bounds.json (total_faces, quad_faces, tri_faces, ngon_faces, quad_pct) after FBX export.`;

const bomCoordinates=[modelAxes,placementAxes,
  'For a new or revised BOM give overall dimensions and each part’s local dimensions, placement and mounting part ID (mountBase) where attached. Use mirrorOf only for true reflections.',
  'Center the footprint at X=Y=0 with the bottom at Z=0. Check the assembled extents, support contacts and symmetry before submitting. Higher parts increase Z, forward offsets decrease Y. Describe world directions separately from image positions.'
].join(' ');

// Only forward project modeling fields. Runtime policies and unrelated host
// options can coexist in the controller's settings object.
export function masterModelingContext(settings={},refining=false) {
  const cfg={topology:'auto',...modelSettings(settings),localModelingOnly:settings.localModelingOnly===true};
  const rules=['Honor modelingSettings throughout planning, revisions and repairs. Blank targets are automatic.'];
  rules.push(refining ? modelAxes+' '+placementAxes : bomCoordinates);
  if (refining) rules.push('Preserve the existing BOM. Work only on the authorized parts and stages.');
  else if (cfg.parts) rules.push(`Use exactly ${cfg.parts} BOM entries, including mirrored instances. Keep that count on every BOM revision.`);
  if (cfg.faces) rules.push(`The whole high model must have ${cfg.faces} polygons ±10% across all instances. Allocate geometry across parts.`);
  if (isQuadTopology(cfg)) rules.push(`Use ≥${QUAD_MIN_PCT}% quads and zero N-gons for Blender meshes.`);
  rules.push(cfg.deliveryMode==='assembled_clay'?
    'Deliver unpainted clay. For a complete model target final, with all parts and required whole views. Use Blender clay for every part including organic parts and mirrors. Review each part, assemble all current parts and verify final clay. Skip coloring, material and Tripo.':
    cfg.localModelingOnly?'Use local Blender for all parts. Tripo is disabled for this task.':
    `Classify surfaces accurately. Organic parts use Tripo. Hard surfaces use Blender clay with ${cfg.hardSurfaceColoring} coloring.`);
  if (cfg.lowPoly) rules.push(`Preserve the high model. The host derives a separate low model ${cfg.automatic?'at whole-model delivery':'on manual request'}.`);
  return {modelingSettings:cfg,modelingInstructions:rules.join(' ')};
}

export function clayModelingBrief({settings={},modelPartCount,limits={},clayRepair}) {
  const lines=[modelAxes,
    'Build in local coordinates about the bottom-center origin with X in [-W/2,W/2], Y in [-D/2,D/2], Z in [0,H]. Leave placement translation, rotation and scale to assembly.'];
  if (settings.faces && modelPartCount) {
    const share=Math.round(settings.faces/modelPartCount);
    const target=Math.max(limits.minFaces??1,Math.min(share,limits.maxFaces??Infinity));
    lines.push(`Whole high model: ${settings.faces} polygons ±10% across ${modelPartCount} BOM entries including mirrors. Aim for about ${target} exported polygons on this part. Respect per-part limits and use geometry for visible detail.`);
  }
  if (isQuadTopology(settings)) lines.push(`The host checks ≥${QUAD_MIN_PCT}% quads and zero N-gons after export. Use even segment counts for rings and bevels. Clean up Boolean N-gons.`);
  if (settings.clayThreshold) lines.push(`Required clay score: ${settings.clayThreshold}/100.`);
  if (clayRepair) lines.push(
    'Request "previous" as well as "references" and "repair" with worker_get_context. Read the previous script as data only. Use the numeric scores and approved references to identify the mismatch. Preserve correct geometry and submit a revised complete script. An unchanged script cannot be resubmitted.');
  if (settings.deliveryMode==='assembled_clay') lines.push(
    'This is the delivered surface. Use neutral clay without textures or paint. Verify the rear and underside, normals, bevels, joint pivots, socket clearances and ground contact before submission. For a revision, measure the flagged defect against matched views, change the affected geometry and preserve the verified proportions elsewhere.');
  lines.push(
    'Use worker_get_context with include ["references","repair"]. Match images to part.references in order. From available artwork and part views list the exact count, side, signed angle and attachment of every structure before building. Build only this part. Keep sockets and support contacts clear for the parts in part.mounts.',
    'Block out named solids first. Use part.rulers when present. Each blockout_zones row gives X,Y,Z ranges. Each sections row gives Z, X intervals and Y intervals in metres. Treat them as silhouette bounds. Preserve gaps. Never export a reference hull.',
    'Check front, profile and plan envelopes within 3% before detailing. Give thin panels real thickness and model openings, recesses and supports in geometry. Keep painted lines flat. Avoid buried pieces, coplanar overlaps and subdivision on beveled boxes.'
  );
  return lines.join('\n');
}

export function assemblyModelingBrief() {
  return [modelAxes,placementAxes,
    'Read the components with worker_get_context. Start from their supplied placements, keeping locked transforms unchanged. Check mounting heights, facing directions and contacts. The host already mirrored mirrorOf meshes. Never flip them again or bake world offsets twice.'
  ].join(' ');
}

export function planPrompt({parts,faces,lowPoly,automatic,topology},refining) {
  const lines = [
    refining ? modelAxes+' '+placementAxes : bomCoordinates,
    'Check repeated and mirrored structures in their local frames. Compare count, mounting, signed elevation and outward direction. A downward screen vector in perspective is NOT proof of negative elevation. Verify exceptions against independent evidence, not later views derived from the same guess. Flag unresolved differences explicitly.',
    'Build silhouette changes, recesses, openings, bevels and load-bearing details in geometry before painting. Check untextured oblique views. Never substitute albedo lines for structure or pad the polygon count with invisible subdivisions.',
    'Before changing UV0 check every texture channel, including emission. If textures depend on the old UV layout, preserve those objects or rebake all affected maps together. Check the exported FBX, not just the color render.'
  ];
  const quad = topology === 'quad';
  if (quad) lines.push(quadPrompt);
  if (!refining) {
    if (parts) lines.push(`Exactly ${parts} logical parts for the whole model. ${parts===1 ? 'Build one whole mesh asset without a partId.' : 'Record the BOM, build each distinct partId, then assemble exactly these components. No flattened rebuild in place of assembly.'}`);
    if (faces) lines.push(`Target ${faces} high-model polygons TOTAL (±10%, not triangles). Allocate across the entire model by structural complexity. Read faces from the exported receipts and revise geometry to meet the budget.`);
    if (parts || faces || lowPoly || quad) lines.push('Deliver the completed high model with the final command. Do not finalize a single component.');
  }
  lines.push(`Only produce the high asset. ${lowPoly ? `The host handles ${quad ? 'quad ' : ''}low-poly generation ${automatic ? 'after successful Goal completion' : 'after manual confirmation'}.` : 'No retopology requested.'}`);
  return lines.join('\n');
}

// Intermediate component builds are not subject to the entire scene's budget.
export function deliveryIssue(asset,settings,refining) {
  if (refining || !asset || asset.stage !== 'final') return '';
  const {parts,faces,lowPoly} = settings;
  const quad = isQuadTopology(settings);
  if ((parts || faces || lowPoly || quad) && asset.partId) return '需要整模成品 / Finalize the whole model, not an individual part.';
  if (quad) {
    const issue = quadIssue(asset.topologyStats,asset.faces);
    if (issue) return issue;
  }
  const count = asset.components?.length || 1;
  if (parts && parts !== count) return `拆件数不符 / Expected ${parts} assembled parts, got ${count}. Rebuild the assembly.`;
  if (faces && (!Number.isInteger(asset.faces) || Math.abs(asset.faces-faces) > faces*.1)) {
    return `总面数未达标 / Expected ${faces} polygons ±10%, got ${asset.faces}. Revise the high mesh.`;
  }
  return '';
}

export function autoLowPoly(settings,asset,run,goalStatus) {
  return Boolean(settings.lowPoly && settings.automatic && goalStatus === 'completed' &&
    asset?.stage === 'final' && !asset.partId && asset.createdBy === run);
}

// A one-entry BOM retains its component ID in the immutable final receipt.
// The corresponding whole-model preview can still serve as a low-poly source.
export function singlePartFinal(state,asset) {
  return asset?.stage==='final' && !state?.forkScope && state?.bom?.parts.length===1 && state.bom.parts[0].id===asset.partId;
}

// Manual and legacy automatic actions resolve an already published high model.
export async function deriveLowPoly({projectPath,dir,key,request,assertCurrent,automatic=false,inputVersion,ctx}) {
  const original = await fs.readFile(projectPath);
  const {project} = await unpackProject(original);
  const settings = projectSettings(project.nodeGraph);
  if (!settings.lowPoly || (automatic && !settings.automatic)) throw Error('请先勾选低模拓扑 / Low-poly generation is disabled');
  const found = highModels(project.nodeGraph).find(({candidate:c}) => c.id === request.candidateId &&
    c.checkpointId === request.checkpointId && c.sha256 === request.sha256);
  if (!found || project.id !== request.projectId) throw Error('高模版本已变更 / High model changed');
  async function scope() {
    return withProjectTransaction({projectDir:path.dirname(projectPath)},async tx=>{
      assertActiveWorkspace(tx,dir,project.id);
      if (inputVersion) checkWorkspaceVersion(tx,dir,project.id,inputVersion);
      if (ctx && (ctx.state.inputVersion!==inputVersion || ctx.dir!==dir ||
        (await resolveActiveBinding({...ctx,cache:new Map()},null,'final')).head.id!==request.checkpointId))
        throw Error('High model changed');
    });
  }
  await scope();
  const source = await checkpoint(dir,request.checkpointId).catch(()=>null);
  if (!source || source.stage !== 'final' || source.sha256 !== request.sha256 || (source.partId && !singlePartFinal(ctx?.state,source))) {
    throw Error('当前工作区缺少对应的高模检查点或文件已更改 / Missing or changed high checkpoint');
  }
  assertCurrent();
  const low = await buildLowPoly(dir,source,settings.lowFaces,randomUUID(),settings.topology || 'auto');
  assertCurrent();
  await scope();
  const published = await publishAgentAsset(projectPath,{...low,workspaceDir:dir,checkpointId:low.id,id:`Blender-${key.slice(0,6)}-Low`,
    expectedProject:original,assertCurrent});
  return {...published,faces:low.faces,sourceFaces:low.sourceFaces,topology:low.topology,topologyStats:low.topologyStats};
}
