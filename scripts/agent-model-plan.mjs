import {withProjectTransaction,checkWorkspaceVersion,assertActiveWorkspace} from '../server/server-project-tx.mjs';
import {resolveActiveBinding} from './agent-route.mjs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {unpackProject} from '../public/mgem-project.mjs';
import {highModels,isQuadTopology,projectSettings,QUAD_MIN_PCT} from '../public/agent-model-settings.mjs';
import {buildLowPoly,checkpoint,quadIssue} from './blender-agent.mjs';
import {publishAgentAsset} from './agent-projection.mjs';

export const quadPrompt = `Quad topology: ≥${QUAD_MIN_PCT}% quads, 0 N-gons. Use even segment counts for rings and bevels, ao.cap_ring_quads or quad_caps=True, ao.add_quad_sphere and ao.quadrangulate_bmesh. Clean up Boolean N-gons. Check receipt.json topologyStats against geometry/scene_bounds.json (total_faces, quad_faces, tri_faces, ngon_faces, quad_pct) after FBX export.`;

export function planPrompt({parts,faces,lowPoly,automatic,topology},refining) {
  const lines = [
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

// Manual and automatic actions resolve the same immutable, already published high model.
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
  if (!source || source.stage !== 'final' || source.sha256 !== request.sha256 || source.partId) {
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
