import {createHash} from 'node:crypto';

// Frozen wire contract, copied from §3.2. The desktop Ajv oracle is test-only.
export const MASTER_CANONICAL_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["v","projectId","taskId","action","args"],
  "properties": {
    "v": {"const":1},
    "projectId": {"$ref":"#/$defs/key"},
    "taskId": {"$ref":"#/$defs/uuid"},
    "action": {"enum":["status","inspect","plan","advance","pause","revise","select","verify","export","skill"]},
    "args": {"type":"object"},
    "expectedRevision": {"$ref":"#/$defs/counter"},
    "idempotencyKey": {"$ref":"#/$defs/uuid"}
  },
  "oneOf": [
    {"properties":{"action":{"const":"status"},"args":{"$ref":"#/$defs/status"}}},
    {"properties":{"action":{"const":"inspect"},"args":{"$ref":"#/$defs/inspect"}}},
    {"properties":{"action":{"const":"plan"},"args":{"$ref":"#/$defs/plan"}}},
    {"properties":{"action":{"const":"advance"},"args":{"$ref":"#/$defs/advance"}}},
    {"properties":{"action":{"const":"pause"},"args":{"$ref":"#/$defs/pause"}}},
    {"properties":{"action":{"const":"revise"},"args":{"$ref":"#/$defs/revise"}}},
    {"properties":{"action":{"const":"select"},"args":{"$ref":"#/$defs/select"}}},
    {"properties":{"action":{"const":"verify"},"args":{"$ref":"#/$defs/verify"}}},
    {"properties":{"action":{"const":"export"},"args":{"$ref":"#/$defs/export"}}},
    {"properties":{"action":{"const":"skill"},"args":{"$ref":"#/$defs/skill"}}}
  ],
  "if": {
    "anyOf": [
      {"properties":{"action":{"enum":["status","inspect"]}}},
      {
        "properties": {
          "action": {"const":"skill"},
          "args": {"type":"object","properties":{"op":{"enum":["list","read"]}},"required":["op"]}
        }
      }
    ]
  },
  "then": {"properties":{"idempotencyKey":false}},
  "else": {"properties":{"expectedRevision":true,"idempotencyKey":true},"required":["expectedRevision","idempotencyKey"]},
  "$defs": {
    "uuid": {"type":"string","pattern":"^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$"},
    "key": {"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$"},
    "part": {"$ref":"#/$defs/key"},
    "hash": {"type":"string","pattern":"^[a-f0-9]{64}$"},
    "counter": {"type":"integer","minimum":0,"maximum":9007199254740991},
    "message": {"type":"string","minLength":1,"maxLength":2000},
    "stage": {
      "enum": [
        "bom",
        "whole_views",
        "part_design",
        "part_views",
        "clay",
        "coloring",
        "material",
        "tripo_mesh",
        "tripo_retexture",
        "assembly",
        "final"
      ]
    },
    "budget": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "maxDecisionTurns",
        "maxModelRequests",
        "maxToolCalls",
        "maxJobs",
        "maxParallel",
        "maxAttemptsPerStage",
        "maxTokens",
        "maxImages",
        "maxTripoCalls",
        "maxCostMicros",
        "maxActiveMs"
      ],
      "properties": {
        "maxModelRequests": {"type":"integer","minimum":1,"maximum":65536},
        "maxToolCalls": {"type":"integer","minimum":1,"maximum":65536},
        "maxDecisionTurns": {"type":"integer","minimum":1,"maximum":128},
        "maxJobs": {"type":"integer","minimum":1,"maximum":4096},
        "maxParallel": {"type":"integer","minimum":1,"maximum":64},
        "maxAttemptsPerStage": {"type":"integer","minimum":1,"maximum":128},
        "maxTokens": {"type":"integer","minimum":1,"maximum":100000000},
        "maxImages": {"type":"integer","minimum":0,"maximum":4096},
        "maxTripoCalls": {"type":"integer","minimum":0,"maximum":4096},
        "maxCostMicros": {"type":"integer","minimum":0,"maximum":1000000000000},
        "maxActiveMs": {"type":"integer","minimum":1,"maximum":86400000}
      }
    },
    "viewBoxes": {"type":"array","minItems":1,"maxItems":16,
      "items":{"type":"array","minItems":4,"maxItems":4,"items":{"type":"number","minimum":0,"maximum":1}}},
    "placement": {
      "type": "object",
      "additionalProperties": false,
      "required": ["position"],
      "properties": {
        "position": {"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","minimum":-10000,"maximum":10000}},
        "rotation": {"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","minimum":-3600,"maximum":3600}},
        "scale": {"type":"number","exclusiveMinimum":0,"maximum":1000}
      }
    },
    "bomPart": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id","name","surfaceType"],
      "properties": {
        "id": {"$ref":"#/$defs/part"},
        "name": {"type":"string","minLength":1,"maxLength":120},
        "surfaceType": {"enum":["organic","hard_surface"]},
        "description": {"type":"string","minLength":1,"maxLength":500},
        "mountBase": {"type":"string","minLength":1,"maxLength":240},
        "dimensions": {
          "type": "array",
          "minItems": 3,
          "maxItems": 3,
          "items": {"type":"number","minimum":0,"maximum":10000,"exclusiveMinimum":0}
        },
        "size": {"type":"number","exclusiveMinimum":0,"maximum":10000},
        "relativeSize": {"type":"number","exclusiveMinimum":0,"maximum":1.5},
        "placement": {"$ref":"#/$defs/placement"},
        "mirrorOf": {"$ref":"#/$defs/part"},
        "mirrorAxis": {"enum":["x","y","z"]}
      }
    },
    "status": {
      "type": "object",
      "additionalProperties": false,
      "required": [],
      "properties": {"afterSeq":{"$ref":"#/$defs/counter"},"limit":{"type":"integer","minimum":1,"maximum":100}}
    },
    "inspect": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","inputId"],
          "properties": {"kind":{"const":"input"},"inputId":{"$ref":"#/$defs/key"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","id"],
          "properties": {
            "kind": {"const":"checkpoint"},
            "id": {"$ref":"#/$defs/uuid"},
            "include": {
              "type": "array",
              "items": {"enum":["receipt","quality","lineage","previews"]},
              "minItems": 1,
              "maxItems": 4,
              "uniqueItems": true
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","partId"],
          "properties": {"kind":{"const":"part"},"partId":{"$ref":"#/$defs/part"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","operationId"],
          "properties": {"kind":{"const":"operation"},"operationId":{"$ref":"#/$defs/uuid"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","decisionId"],
          "properties": {"kind":{"const":"milestone"},"decisionId":{"$ref":"#/$defs/uuid"}}
        }
      ]
    },
    "plan": {
      "type": "object",
      "additionalProperties": false,
      "required": ["goal","target","wholeViews","budget","intent","bomConfirmation"],
      "properties": {
        "intent": {"enum":["analysis_only","production"]},
        "bomConfirmation": {"enum":["required","auto"]},
        "proposedBom": {
          "type":"object",
          "additionalProperties":false,
          "required":["parts"],
          "properties":{
            "parts":{"type":"array","items":{"$ref":"#/$defs/bomPart"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "dimensions":{"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","exclusiveMinimum":0,"maximum":10000}},
            "summary":{"$ref":"#/$defs/message"}
          }
        },
        "goal": {"$ref":"#/$defs/message"},
        "target": {"$ref":"#/$defs/stage"},
        "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
        "wholeViews": {"enum":["required","skip"]},
        "budget": {"$ref":"#/$defs/budget"}
      }
    },
    "advance": {
      "type": "object",
      "additionalProperties": false,
      "required": ["planId","until","maxJobs"],
      "properties": {
        "planId": {"$ref":"#/$defs/uuid"},
        "until": {"enum":["next_milestone","one_stage"]},
        "maxJobs": {"type":"integer","minimum":1,"maximum":4096},
        "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
        "decisionId": {"$ref":"#/$defs/uuid"}
      }
    },
    "pause": {
      "type": "object",
      "additionalProperties": false,
      "required": ["mode","reason"],
      "properties": {"mode":{"enum":["drain","cancel"]},"reason":{"$ref":"#/$defs/message"}}
    },
    "revise": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","baseId","parts","reason"],
          "properties": {
            "kind": {"const":"bom"},
            "baseId": {"$ref":"#/$defs/uuid"},
            "parts": {"type":"array","items":{"$ref":"#/$defs/bomPart"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "dimensions": {
              "type": "array",
              "minItems": 3,
              "maxItems": 3,
              "items": {"type":"number","minimum":0,"maximum":10000,"exclusiveMinimum":0}
            },
            "reason": {"$ref":"#/$defs/message"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","partIds","surfaceType","reason"],
          "properties": {
            "kind": {"const":"route"},
            "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "surfaceType": {"enum":["organic","hard_surface"]},
            "reason": {"$ref":"#/$defs/message"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","stage","brief","reason"],
          "properties": {
            "kind": {"const":"strategy"},
            "baseId": {"$ref":"#/$defs/uuid"},
            "materialSettings": {
              "type":"object","additionalProperties":false,"minProperties":1,
              "properties":{
                "roughness":{"type":"number","minimum":0,"maximum":1},
                "specular":{"type":"number","minimum":0,"maximum":1},
                "metallic":{"type":"number","minimum":0,"maximum":1}
              }
            },
            "viewEdit": {
              "type":"object","additionalProperties":false,"required":["redrawViews"],
              "properties":{
                "redrawViews":{"type":"array","minItems":1,"maxItems":6,"uniqueItems":true,
                  "items":{"enum":["front","left","right","back","top","bottom"]}},
                "redrawBoxes":{"type":"object","additionalProperties":false,"properties":{
                  "front":{"$ref":"#/$defs/viewBoxes"},"left":{"$ref":"#/$defs/viewBoxes"},
                  "right":{"$ref":"#/$defs/viewBoxes"},"back":{"$ref":"#/$defs/viewBoxes"},
                  "top":{"$ref":"#/$defs/viewBoxes"},"bottom":{"$ref":"#/$defs/viewBoxes"}
                }}
              }
            },
            "geometryEdits":{"type":"array","minItems":1,"maxItems":32,"items":{
              "type":"object","additionalProperties":false,"required":["operationId","meshName","op","params"],
              "properties":{
                "operationId":{"type":"string","pattern":"^[A-Za-z][A-Za-z0-9_-]{0,63}$"},
                "meshName":{"type":"string","minLength":1,"maxLength":255},
                "op":{"enum":["translate","rotate","scale","bevel"]},
                "params":{"type":"object","additionalProperties":false,"properties":{
                  "x":{"type":"number"},"y":{"type":"number"},"z":{"type":"number"},
                  "width":{"type":"number","minimum":0.000001,"maximum":100},
                  "segments":{"type":"integer","minimum":1,"maximum":12}
                }}
              }
            }},
            "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "stage": {"$ref":"#/$defs/stage"},
            "brief": {"$ref":"#/$defs/message"},
            "reason": {"$ref":"#/$defs/message"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","inputDigest","reason"],
          "properties": {"kind":{"const":"inputs"},"inputDigest":{"$ref":"#/$defs/hash"},"reason":{"$ref":"#/$defs/message"}}
        }
      ]
    },
    "select": {
      "type": "object",
      "additionalProperties": false,
      "required": ["checkpointId","scope","reason"],
      "if": {"properties":{"scope":{"const":"part"}}},
      "then": {"properties":{"partId":{"$ref":"#/$defs/part"}},"required":["partId"]},
      "else": {"properties":{"partId":false}},
      "properties": {
        "checkpointId": {"$ref":"#/$defs/uuid"},
        "scope": {"enum":["part","root"]},
        "partId": {"$ref":"#/$defs/part"},
        "reason": {"$ref":"#/$defs/message"}
      }
    },
    "verify": {
      "type": "object",
      "additionalProperties": false,
      "required": ["checkpointId","scope","evidenceDigest"],
      "properties": {
        "checkpointId": {"$ref":"#/$defs/uuid"},
        "scope": {"enum":["stage","delivery"]},
        "evidenceDigest": {"$ref":"#/$defs/hash"}
      }
    },
    "export": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["mode","ids","formats"],
          "properties": {
            "mode": {"const":"ids"},
            "ids": {"type":"array","items":{"$ref":"#/$defs/uuid"},"minItems":1,"maxItems":32,"uniqueItems":true},
            "formats": {"type":"array","items":{"enum":["fbx","glb"]},"minItems":1,"maxItems":2,"uniqueItems":true},
            "includeVetoed": {"type":"boolean"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["mode","count","formats"],
          "properties": {
            "mode": {"const":"top_n"},
            "count": {"type":"integer","minimum":1,"maximum":32},
            "formats": {"type":"array","items":{"enum":["fbx","glb"]},"minItems":1,"maxItems":2,"uniqueItems":true},
            "stages": {
              "type": "array",
              "items": {"enum":["clay","coloring","material","tripo_mesh","tripo_retexture","assembly","final","lowpoly"]},
              "minItems": 1,
              "maxItems": 8,
              "uniqueItems": true
            },
            "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":32,"uniqueItems":true},
            "dedupeByPart": {"type":"boolean"},
            "includeVetoed": {"type":"boolean"}
          }
        }
      ]
    },
    "skill": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["op"],
          "properties": {"op":{"const":"list"},"stage":{"$ref":"#/$defs/stage"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["op","skillId","version"],
          "properties": {"op":{"const":"read"},"skillId":{"$ref":"#/$defs/key"},"version":{"$ref":"#/$defs/hash"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["op","stage","title","content","evidenceIds"],
          "properties": {
            "op": {"const":"propose"},
            "stage": {"$ref":"#/$defs/stage"},
            "title": {"type":"string","minLength":1,"maxLength":120},
            "content": {"type":"string","minLength":1,"maxLength":8192},
            "evidenceIds": {"type":"array","items":{"$ref":"#/$defs/uuid"},"minItems":1,"maxItems":8,"uniqueItems":true}
          }
        }
      ]
    }
  }
};

const schema = MASTER_CANONICAL_SCHEMA;
export const MASTER_ACTIONS = schema.properties.action.enum;
export const MAX_FRAME = 512 * 1024;
const codes = {
  401:'AUTH_REVOKED',
  400:'INVALID_REQUEST CURSOR_INVALID UNSUPPORTED_VERSION',
  403:'FORBIDDEN SCOPE_DENIED APPROVAL_REQUIRED SANDBOX_UNAVAILABLE',
  404:'NOT_FOUND NO_EXPORTABLE_ASSET',
  409:'REVISION_CONFLICT IDEMPOTENCY_CONFLICT STALE_EPOCH STALE_DECISION INPUT_CHANGED INVALID_STATE BUSY',
  422:'ROUTE_INVALID LINEAGE_INVALID ARTIFACT_CORRUPT AUDIT_MISSING AUDIT_INVALID QUALITY_FAILED JOIN_MISMATCH NO_PROGRESS CONSTRAINT_CONFLICT WORKSPACE_CONTAMINATED',
  424:'VISION_REQUIRED PROVIDER_UNAVAILABLE RUNTIME_INCOMPATIBLE BLENDER_REQUIRED VISION_RUNTIME_INCOMPATIBLE TRIPO_AUTH_REQUIRED TRIPO_BLOCKED TRIPO_FAILED',
  429:'BUDGET_EXHAUSTED RATE_LIMITED',
  503:'IO_RETRYABLE OUTCOME_UNKNOWN LEDGER_CORRUPT',
  500:'INTERNAL',
  terminal:'CANCELLED TIMEOUT WORKER_FAILED',
};
export const MASTER_ERROR_CODES = Object.freeze(Object.fromEntries(Object.entries(codes).flatMap(
  ([http, names]) => names.split(' ').map(code => [code, Object.freeze({
    code, http:Number(http) || null, retryable:['IO_RETRYABLE','RATE_LIMITED'].includes(code),
  })]))));

export function guard(ok, code='INVALID_REQUEST', field) {
  if (!ok) throw Object.assign(new Error(code), {code,field});
}
export function publicError(error) {
  const code = Object.hasOwn(MASTER_ERROR_CODES,error?.code) ? error.code : 'INTERNAL';
  const retryable = MASTER_ERROR_CODES[code].retryable && error.safeToRetry === true;
  return {code,message:code,retryable,...(code==='CONSTRAINT_CONFLICT' && error.conflicts && {conflicts:error.conflicts}),...(retryable && Number.isSafeInteger(error.retryAfterMs)
    ? {retryAfterMs:error.retryAfterMs} : {})};
}

export const sha256Hex = input => createHash('sha256').update(input).digest('hex');
export const digest = value => sha256Hex(canonicalJson(value));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validText = s => typeof s === 'string' && !/[\uD800-\uDFFF]/u.test(s);
const validNumber = n => Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n));

// Do not stringify a sorted object: JS would reorder integer-like keys.
export function canonicalJson(value, maxDepth=128) {
  const ancestors = new Set();
  function encode(v, depth) {
    if (v === null || typeof v === 'boolean' || validText(v) || validNumber(v)) return JSON.stringify(v);
    guard(depth < maxDepth && typeof v === 'object' && !ancestors.has(v));
    ancestors.add(v);
    const keys = Object.keys(v);
    const array = Array.isArray(v);
    guard(array || [Object.prototype,null].includes(Object.getPrototypeOf(v)));
    guard(Reflect.ownKeys(v).length === keys.length + Number(array));
    if (array) guard(keys.length === v.length && keys.every((k,i)=>String(i)===k));
    const fields = (array ? keys : keys.sort()).map(k=>{
      guard(validText(k) && Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value'));
      return (array ? '' : JSON.stringify(k)+':') + encode(v[k],depth+1);
    });
    ancestors.delete(v);
    return (array ? '[' : '{') + fields.join(',') + (array ? ']' : '}');
  }
  return encode(value,0);
}

// Parse keys before constructing the object, including escape-equivalent keys.
export function parseFrame(raw) {
  if (raw instanceof Uint8Array) {
    guard(raw.byteLength < MAX_FRAME);
    try { raw = new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(raw); }
    catch { guard(false); }
  }
  if (typeof raw !== 'string') raw = canonicalJson(raw,16);
  guard(Buffer.byteLength(raw) < MAX_FRAME && validText(raw));
  const token = /[ \t\n\r]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:])/y;
  function take() {
    const hit = token.exec(raw);
    guard(hit);
    return hit[1];
  }
  function scalar(t) {
    guard(!'{}[],:'.includes(t));
    const v = JSON.parse(t);
    guard(typeof v !== 'string' || validText(v));
    guard(typeof v !== 'number' || validNumber(v));
    return v;
  }
  function read(t,depth) {
    if (t !== '[' && t !== '{') return scalar(t);
    guard(depth < 16);
    const array = t === '[', close = array ? ']' : '}', out = array ? [] : {};
    let next = take();
    if (next === close) return out;
    for (;;) {
      if (array) out.push(read(next,depth+1));
      else {
        guard(next.startsWith('"'));
        const key = scalar(next);
        guard(!Object.hasOwn(out,key) && take() === ':');
        Object.defineProperty(out,key,{value:read(take(),depth+1),enumerable:true,writable:true,configurable:true});
      }
      next = take();
      if (next === close) return out;
      guard(next === ',');
      next = take();
    }
  }
  const result = read(take(),0);
  guard(/^[ \t\n\r]*$/.test(raw.slice(token.lastIndex)));
  return result;
}

const deref = node => node.$ref ? deref(schema.$defs[node.$ref.slice('#/$defs/'.length)]) : node;
// Interpreter for the closed vocabulary of the frozen schema. No evaluation or remote refs.
function matches(node, v) {
  node = deref(node);
  if (typeof node === 'boolean') return node;
  if (node.type && !(node.type === 'integer' ? Number.isSafeInteger(v)
    : node.type === 'array' ? Array.isArray(v) : node.type === 'object' ? object(v)
    : typeof v === node.type)) return false;
  if (Object.hasOwn(node,'const') && v !== node.const || node.enum && !node.enum.includes(v)) return false;
  if (node.oneOf && node.oneOf.filter(n=>matches(n,v)).length !== 1) return false;
  if (node.anyOf && !node.anyOf.some(n=>matches(n,v))) return false;
  if (node.if && !matches(matches(node.if,v) ? node.then : node.else,v)) return false;
  if (typeof v === 'number' && (!validNumber(v) || v < node.minimum || v > node.maximum || v <= node.exclusiveMinimum)) return false;
  if (typeof v === 'string') {
    const length = Array.from(v).length;
    if (length < node.minLength || length > node.maxLength || node.pattern && !new RegExp(node.pattern,'u').test(v)) return false;
  }
  if (Array.isArray(v)) {
    if (v.length < node.minItems || v.length > node.maxItems) return false;
    if (node.items && !v.every(item=>matches(node.items,item))) return false;
    if (node.uniqueItems && new Set(v.map(item=>canonicalJson(item))).size !== v.length) return false;
  }
  if (object(v)) {
    if (node.minProperties && Object.keys(v).length < node.minProperties) return false;
    if (node.required?.some(k=>!Object.hasOwn(v,k))) return false;
    for (const k of Object.keys(v)) {
      if (Object.hasOwn(node.properties || {},k)) {
        if (!matches(node.properties[k],v[k])) return false;
      } else if (node.additionalProperties === false) return false;
    }
  }
  return true;
}
export function matchesDefinition(name,value) {
  return Object.hasOwn(schema.$defs,name) && matches(schema.$defs[name],value);
}
export function validateCanonicalRequest(envelope) {
  try {
    return Buffer.byteLength(canonicalJson(envelope,16)) < MAX_FRAME && matches(schema,envelope);
  } catch { return false; }
}

function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (!object(node)) return node;
  return Object.fromEntries(Object.entries(deref(node)).map(([k,v])=>[k,expand(v)]));
}
const nested = node => ['object','array'].includes(deref(node).type);
// Prompt metadata belongs to the provider adapter. Keep the signed v1 wire
// schema unchanged, including on routes that require JSON strings.
export const modelAxes='Blender Z-up, front -Y, back +Y, object left +X (screen right in front view), object right -X. '+
  'Use metres and XYZ dimensions [width, depth, height].';
export const placementAxes='placement.position is the world XYZ location of the local bottom-center origin. '+
  'placement.rotation is XYZ Euler in degrees, yaw around Z. Apply uniform scale once.';

export function buildProviderToolSchemas({flatStrings=false}={}) {
  return MASTER_ACTIONS.map(action=>{
    const def = schema.$defs[action];
    const branches = (def.oneOf || [def]).map(branch=>{
      const read = ['status','inspect'].includes(action) || (action==='skill' && branch.properties.op.const!=='propose');
      const properties = {expectedRevision:expand(schema.properties.expectedRevision)};
      const required = read ? [] : ['expectedRevision','idempotencyKey'];
      if (!read) properties.idempotencyKey = expand(schema.properties.idempotencyKey);
      for (const [k,node] of Object.entries(branch.properties)) {
        const json = flatStrings && nested(node), name = json ? k+'Json' : k;
        properties[name] = json ? {type:'string'} : expand(node);
        if (action==='plan' && k==='proposedBom' || action==='revise' && k==='parts')
          properties[name].description=modelAxes+' '+placementAxes;
        if (action==='revise' && k==='dimensions') properties[name].description=modelAxes;
        if (branch.required.includes(k)) required.push(name);
      }
      return {...expand(branch),properties,required};
    });
    return {name:'master_'+action,inputSchema:branches.length===1 ? branches[0] : {type:'object',oneOf:branches}};
  });
}

export function normalizeAdapterEnvelope(context, rawInput) {
  const {action,projectId,taskId} = context;
  guard(MASTER_ACTIONS.includes(action) && (!context.toolName || context.toolName==='master_'+action));
  const input = parseFrame(rawInput);
  guard(object(input));
  const out = {v:1,projectId,taskId,action,args:{}};
  const def = schema.$defs[action];
  for (const [key,value] of Object.entries(input)) {
    if (key==='expectedRevision' || key==='idempotencyKey') {
      out[key] = value;
      continue;
    }
    const json = key.endsWith('Json'), k = json ? key.slice(0,-4) : key;
    guard((def.oneOf || [def]).some(b=>Object.hasOwn(b.properties,k) && (!json || nested(b.properties[k]))));
    guard(!Object.hasOwn(out.args,k) && (!json || typeof value==='string'));
    out.args[k] = json ? parseFrame(value) : value;
    if (json) guard(typeof out.args[k] === 'object' && out.args[k] !== null);
  }
  guard(validateCanonicalRequest(out));
  return out;
}
