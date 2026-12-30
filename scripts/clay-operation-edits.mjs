import path from 'node:path';
import {fileState} from '../server/server-project-tx.mjs';
import {guard} from './master-schema.mjs';

const limit=256*1024;
const axes=['x','y','z'];
const valid=condition=>guard(condition,'INVALID_REQUEST','geometryEdits');
const record=value=>!!value && typeof value==='object' && !Array.isArray(value) &&
  [Object.prototype,null].includes(Object.getPrototypeOf(value));

// This accepts partial edits. Only a verified checkpoint can supply omitted
// fields (e.g. the width when changing just the segment count of a bevel).
export function normalizeClayOperationEdits(edits) {
  valid(Array.isArray(edits) && edits.length>=1 && edits.length<=32);
  return validatedRecipe(edits);
}

// A single incoming edit is still capped at 32. Preserve the validated
// baseline of prior versions when the next patch introduces new handles.
// The complete recipe stays ordered, bounded and hash-pinned by the receipt.
function validatedRecipe(edits) {
  valid(Array.isArray(edits) && edits.length>=1 && edits.length<=256);
  const ids=new Set(),bevels=new Set(),rows=[];
  for(const row of edits) {
    valid(record(row) && Object.keys(row).length===4 &&
      ['operationId','meshName','op','params'].every(k=>Object.hasOwn(row,k)));
    const {operationId,meshName,op,params}=row;
    valid(typeof operationId==='string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(operationId) && !ids.has(operationId));
    ids.add(operationId);
    valid(typeof meshName==='string' && meshName.trim()===meshName && meshName &&
      [...meshName].length<=255 && !/[\p{Cc}\p{Cs}]/u.test(meshName));
    valid(['translate','rotate','scale','bevel'].includes(op) && record(params));
    const keys=op==='bevel'?['width','segments']:axes;
    if(op==='bevel') {
      valid(!bevels.has(meshName));
      bevels.add(meshName);
    }
    const fields=Object.keys(params);
    valid(fields.length && fields.every(k=>keys.includes(k)));
    const clean={};
    for(const key of keys) {
      if(!Object.hasOwn(params,key)) continue;
      const v=params[key];
      valid(Number.isFinite(v));
      if(op==='scale') valid(v>=0.001 && v<=1000);
      else if(op==='translate') valid(Math.abs(v)<=10000);
      else if(op==='rotate') valid(Math.abs(v)<=360);
      else if(key==='width') valid(v>=0.000001 && v<=100);
      else valid(Number.isInteger(v) && v>=1 && v<=12);
      clean[key]=v===0?0:v;
    }
    rows.push({operationId,meshName,op,params:clean});
  }
  return rows;
}

// Keep the original build script byte-for-byte. Only this complete, versioned
// suffix is regenerated. Its input is hex-encoded JSON, never Python source.
const marker='\n# MORPHOGEM_CLAY_OPERATIONS_V1\n';
const runner=`def _mg_apply_clay_operations(payload):
    import bpy, bmesh, json, math
    from mathutils import Euler, Matrix, Vector
    bpy.context.view_layer.update()
    groups = {}
    for row in json.loads(bytes.fromhex(payload)):
        groups.setdefault(row["meshName"], []).append(row)
    for name, rows in groups.items():
        obj = bpy.context.scene.objects.get(name)
        if (obj is None or obj.type != "MESH" or obj.mode != "OBJECT"
                or obj.data.shape_keys or not obj.data.polygons):
            # Avoid a traceback trying to read the sandbox's private bootstrap.
            raise SystemExit("Expected a nonempty clay mesh in object mode: " + name)
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        # Work about the object's origin in the part's coordinate axes.
        # Translate this pivot with the mesh, never the object's children.
        basis = obj.matrix_world.to_3x3().to_4x4()
        offset = Vector((0, 0, 0))
        bm = bmesh.new()
        try:
            bm.from_mesh(obj.data)
            bm.transform(basis)
            for row in rows:
                op, p = row["op"], row["params"]
                xyz = tuple(p.get(k, 1 if op == "scale" else 0) for k in "xyz")
                if op == "translate":
                    offset += Vector(xyz)
                elif op == "rotate":
                    bm.transform(Euler(tuple(math.radians(v) for v in xyz), "XYZ").to_matrix().to_4x4())
                elif op == "scale":
                    bm.transform(Matrix.Diagonal((*xyz, 1)))
                elif op == "bevel":
                    bm.normal_update()
                    edges = [e for e in bm.edges if e.is_manifold and e.calc_face_angle(0.0) > math.radians(30)]
                    if not edges:
                        raise SystemExit("No sharp manifold edges: " + name)
                    bmesh.ops.bevel(bm, geom=edges, offset=p["width"], segments=p.get("segments", 2),
                                    affect="EDGES", clamp_overlap=True)
            bm.transform(basis.inverted() @ Matrix.Translation(offset))
            if not all(math.isfinite(c) for v in bm.verts for c in v.co):
                raise SystemExit("Invalid clay coordinates: " + name)
            bm.normal_update()
            bm.to_mesh(obj.data)
            obj.data.update()
        finally:
            bm.free()
    bpy.context.view_layer.update()
`;
const call='_mg_apply_clay_operations("';
const end='")\n';
const suffix=rows=>marker+runner+call+Buffer.from(JSON.stringify(rows)).toString('hex')+end;

function parseScript(script) {
  guard(typeof script==='string' && script.trim() && !script.includes('\0') &&
    Buffer.byteLength(script)<=limit,'ARTIFACT_CORRUPT');
  const start=script.indexOf(marker);
  if(start===-1) return {base:script,rows:[]};
  const tail=script.slice(start);
  try {
    const encoded=tail.slice(marker.length+runner.length+call.length,-end.length);
    const rows=validatedRecipe(JSON.parse(Buffer.from(encoded,'hex').toString('utf8')));
    if(script.slice(0,start).trim() && rows.every(r=>r.op!=='bevel' || r.params.width) && tail===suffix(rows))
      return {base:script.slice(0,start),rows};
  } catch { /* Never treat a damaged generated suffix as a new base script. */ }
  guard(false,'ARTIFACT_CORRUPT');
}

export function readClayOperations(script) {
  return parseScript(script).rows;
}

// The caller resolves and verifies the checkpoint and binds its lineage to
// the job. Recheck the exact bytes used here to close the intervening race.
function readVerifiedScript(checkpoint) {
  guard(checkpoint?.stage==='clay' && typeof checkpoint.scriptPath==='string' &&
    path.basename(checkpoint.scriptPath)==='build.py','LINEAGE_INVALID');
  const {hash,bytes}=fileState(checkpoint.scriptPath);
  guard(bytes?.length && hash===checkpoint.resources?.['build.py'],'ARTIFACT_CORRUPT');
  const script=bytes.toString('utf8');
  guard(Buffer.from(script).equals(bytes),'ARTIFACT_CORRUPT');
  return script;
}

export async function readCheckpointOperations(checkpoint) {
  return readClayOperations(readVerifiedScript(checkpoint));
}

export async function buildEditedClayScript(checkpoint,edits) {
  const changes=normalizeClayOperationEdits(edits);
  const {base,rows}=parseScript(readVerifiedScript(checkpoint));
  const operations=new Map(rows.map(row=>[row.operationId,row]));
  for(const row of changes) {
    const prior=operations.get(row.operationId);
    if(prior) {
      valid(prior.meshName===row.meshName && prior.op===row.op);
      row.params={...prior.params,...row.params};
    }
    if(row.op==='bevel') valid(row.params.width!==undefined);
    operations.set(row.operationId,row);
  }
  const script=base+suffix(validatedRecipe([...operations.values()]));
  valid(Buffer.byteLength(script)<=limit);
  return script;
}
