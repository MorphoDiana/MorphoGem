// Agent's immutable 2D checkpoints. Selection and branch authorization belong to the caller.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {crc32, inflateSync} from 'node:zlib';
import {isDeepStrictEqual} from 'node:util';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const ROLLED_BACK_DIR = '.rolled-back';

export async function isRolledBackCheckpoint(dir, id) {
  if (!dir || typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id)) return false;
  try {
    await fs.lstat(path.join(dir, ROLLED_BACK_DIR, id));
    return true;
  } catch (e) {
    if (e?.code === 'ENOENT') return false;
    return true; // Fail closed if tombstone lookup hits EACCES/IO error
  }
}

export async function readRolledBackSet(dir, dirEntries = null) {
  const out = new Set();
  if (!dir) return out;
  if (Array.isArray(dirEntries) && !dirEntries.includes(ROLLED_BACK_DIR)) return out;
  try {
    for (const name of await fs.readdir(path.join(dir, ROLLED_BACK_DIR))) {
      out.add(name);
      out.add(name.toLowerCase());
    }
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  return out;
}
const directions = ['front','left','right','back','top','bottom'];
const partViewDirections = [...directions,'iso'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => hash(JSON.stringify(value));
const maxReceipt = 1024 * 1024;
function check(ok, message) { if (!ok) throw Error(`Invalid Agent artifact: ${message}`); }
function text(value, field) {
  check(typeof value === 'string' && value.trim(), field);
  return value.trim();
}
function checkId(id) { check(typeof id === 'string' && uuid.test(id), 'checkpoint UUID'); }
function checkPartId(id) {
  check(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id), 'partId');
  return id;
}

// Validate the compressed raster too: an IHDR, filename or signature alone is not evidence.
export function validatePng(buf) {
  const valid = ok => check(ok, 'PNG');
  valid(buf.length >= 45 && buf.toString('hex',0,8) === '89504e470d0a1a0a');
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  const depth = buf[24], color = buf[25], channels = [1,0,3,1,2,0,4][color];
  valid(width && height && width <= 16384 && height <= 16384 && channels &&
    (color === 3 ? [1,2,4,8] : color === 0 ? [1,2,4,8,16] : [8,16]).includes(depth) &&
    !buf[26] && !buf[27] && buf[28] <= 1);
  const chunks = [];
  let palette = false, last;
  for (let i = 8; i < buf.length;) {
    valid(i + 12 <= buf.length);
    const size = buf.readUInt32BE(i), end = i + size + 12;
    const type = buf.toString('latin1',i+4,i+8);
    valid(end <= buf.length && /^[a-zA-Z]{4}$/.test(type) &&
      crc32(buf.subarray(i+4,end-4)) === buf.readUInt32BE(end-4));
    if (i === 8) valid(type === 'IHDR' && size === 13);
    else if (type === 'PLTE') {
      valid(!palette && !chunks.length && color !== 0 && color !== 4 && size && size % 3 === 0 && size <= 3 * Math.min(256,2**depth));
      palette = true;
    } else if (type === 'IDAT') {
      valid((!chunks.length || last === type) && (color !== 3 || palette));
      chunks.push(buf.subarray(i+8,end-4));
    } else if (type === 'IEND') valid(!size && end === buf.length);
    else valid(/^[a-z]/.test(type)); // ancillary chunk
    last = type;
    i = end;
  }
  valid(last === 'IEND' && chunks.length);
  // Adam7 passes: x/y origin and stride. Every scanline starts with one filter byte.
  const passes = buf[28] ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
  const rows = [];
  let length = 0;
  for (const [x,y,dx,dy] of passes) {
    if (x >= width || y >= height) continue;
    const stride = 1 + Math.ceil(Math.ceil((width-x)/dx) * channels * depth / 8);
    for (let row = y; row < height; row += dy) { rows.push(length); length += stride; }
  }
  valid(length <= 256 * 1024 * 1024);
  const data = Buffer.concat(chunks);
  const {buffer,engine} = inflateSync(data,{maxOutputLength:length,info:true});
  valid(engine.bytesWritten === data.length && buffer.length === length && rows.every(i => buffer[i] <= 4));
}

async function directory(dir) {
  check((await fs.lstat(path.resolve(dir))).isDirectory(), 'directory or link');
  return fs.realpath(dir);
}

// root is canonical. Never follow a symlink/junction, hard link, device or NTFS stream.
async function readRegular(root, relative, limit) {
  let file = root;
  const segments = relative.split(/[\\/]/);
  for (const [i,name] of segments.entries()) {
    check(name && !/[. ]$|[\x00-\x1f<>:"|?*]|^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\.|$)/i.test(name), 'relative path');
    file = path.join(file,name);
    if (i < segments.length-1) check((await fs.lstat(file)).isDirectory(), 'linked directory');
  }
  const before = await fs.lstat(file);
  check(before.isFile() && before.nlink === 1 && before.size <= limit && path.relative(file,await fs.realpath(file)) === '', 'unsafe file');
  const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = await handle.stat();
    // Electron on Windows can report dev=0 from lstat but a volume serial from fstat.
    const unknownDevice = process.platform === 'win32' && before.dev === 0;
    check(st.isFile() && st.ino === before.ino && (unknownDevice || st.dev === before.dev) &&
      st.nlink === 1 && st.size === before.size, 'file changed');
    const bytes = Buffer.alloc(st.size);
    for (let offset = 0; offset < bytes.length;) {
      const {bytesRead} = await handle.read(bytes,offset,bytes.length-offset,offset);
      check(bytesRead, 'incomplete file');
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

function checkVec3(value, field, {positive = false, nonZero = false, max = 10000} = {}) {
  check(Array.isArray(value) && value.length === 3 && value.every(v =>
    typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max &&
    (!positive || v > 0) && (!nonZero || v !== 0)), field);
  return value.map(v => Number(v));
}

export function normalizePlacementScale(value = 1) {
  if (Array.isArray(value)) {
    check(value.length === 3 && value[0] === value[1] && value[0] === value[2],
      'placement.scale must be uniform, revise the placement');
    value = value[0];
  }
  check(Number.isFinite(value) && value > 0 && value <= 1000, 'placement.scale must be in (0,1000], revise the placement');
  return value;
}

// A mirrored FBX already contains the local reflection S. Its world rotation
// must be S R S, which reverses the two Euler angles perpendicular to S.
export function mirrorPlacement(placement, axis = 'x') {
  const [x, y, z] = placement?.position || [0, 0, 0];
  const [rx, ry, rz] = placement?.rotation || [0, 0, 0];
  const scale = normalizePlacementScale(placement?.scale);
  const neg = n => (n === 0 ? 0 : -n);
  const a = String(axis || 'x').toLowerCase();
  if (a === 'y') return {position: [x, neg(y), z], rotation: [neg(rx), ry, neg(rz)], scale};
  if (a === 'z') return {position: [x, y, neg(z)], rotation: [neg(rx), neg(ry), rz], scale};
  return {position: [neg(x), y, z], rotation: [rx, neg(ry), neg(rz)], scale};
}

// Resolve omitted mirror fields identically for whole views and assembly,
// without modifying the approved BOM or guessing an unspecified position.
export function bomPartGeometry(part, parts) {
  const {mirrorOf,mirrorAxis='x',mountBase}=part;
  const primary=mirrorOf && parts.find(p=>p.id===mirrorOf);
  const dimensions=part.dimensions ?? primary?.dimensions;
  const placement=part.placement ?? (primary?.placement && mirrorPlacement(primary.placement,mirrorAxis));
  return {
    ...(dimensions && {dimensions}),...(placement && {placement}),
    ...(mountBase && {mountBase}),...(mirrorOf && {mirrorOf,mirrorAxis})
  };
}

function checkPlacement(value, preserveScale) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'placement');
  const keys = Object.keys(value);
  check(keys.includes('position') && keys.every(k => ['position','rotation','scale'].includes(k)), 'placement keys');
  const out = {position: checkVec3(value.position, 'placement.position')};
  if (value.rotation !== undefined) out.rotation = checkVec3(value.rotation, 'placement.rotation', {max: 3600});
  // Legacy receipts hash the original vector, including each of its components.
  if (value.scale !== undefined) out.scale = preserveScale ? value.scale : normalizePlacementScale(value.scale);
  return out;
}

function metadata(manifest, parent, preserveScale = false) {
  const {stage,parts = [],images = {},parents = [],summary = '',dimensions,units} = manifest;
  check(['bom','whole_views','part_design','part_views'].includes(stage), 'stage');
  check(typeof summary === 'string' && Array.isArray(parents), 'summary or parents');
  check((dimensions === undefined && units === undefined) || stage === 'bom', 'BOM-only metric fields');
  const bomDims = dimensions === undefined ? undefined : checkVec3(dimensions, 'dimensions', {positive: true});
  check(units === undefined || units === 'm', 'units');
  if (parent !== null) checkId(parent);
  for (const id of parents) checkId(id);
  const lineage = [...new Set(parent === null ? parents : [parent,...parents])];
  const part = stage.startsWith('part_');
  const partId = part ? checkPartId(manifest.partId) : '';
  const partName = part ? text(manifest.partName,'partName') : '';
  check(Array.isArray(parts) && parts.length <= 64 && (stage === 'bom' ? parts.length > 0 : !parts.length), 'parts');
  const ids = new Set();
  const bom = parts.map(part => {
    const {id,name,description,mirrorOf,mirrorAxis,mountBase,dimensions:partDims,size,relativeSize,placement} = part;
    checkPartId(id);
    check(!ids.has(id) && (description === undefined || typeof description === 'string'), 'duplicate part or description');
    check(mountBase === undefined || (typeof mountBase === 'string' && mountBase.length <= 240), 'mountBase');
    ids.add(id);
    const item = {id,name:text(name,'part name'),...(description === undefined ? {} : {description}),
      ...(mountBase === undefined ? {} : {mountBase:mountBase.trim()})};
    if (Object.hasOwn(part, 'surfaceType')) {
      check(['organic','hard_surface'].includes(part.surfaceType), 'surfaceType must be organic or hard_surface');
      item.surfaceType = part.surfaceType;
    }
    if (partDims !== undefined) item.dimensions = checkVec3(partDims, 'part.dimensions', {positive: true});
    if (size !== undefined) {
      check(typeof size === 'number' && Number.isFinite(size) && size > 0 && size <= 10000, 'part.size');
      if (item.dimensions) {
        const maxDim = Math.max(...item.dimensions);
        check(Math.abs(maxDim - size) <= Math.max(1e-3, 0.05 * size), 'part.dimensions vs part.size mismatch');
      }
      item.size = Number(size);
    }
    if (relativeSize !== undefined) {
      check(typeof relativeSize === 'number' && Number.isFinite(relativeSize) && relativeSize > 0 && relativeSize <= 1.5, 'part.relativeSize');
      item.relativeSize = Number(relativeSize);
    }
    if (placement !== undefined) item.placement = checkPlacement(placement,preserveScale);
    if (mirrorOf !== undefined) {
      checkPartId(mirrorOf);
      check(mirrorOf !== id, 'self mirrorOf');
      const axis = mirrorAxis === undefined ? 'x' : String(mirrorAxis).toLowerCase();
      check(['x','y','z'].includes(axis), 'mirrorAxis');
      item.mirrorOf = mirrorOf;
      if (mirrorAxis !== undefined || axis !== 'x') item.mirrorAxis = axis;
    } else {
      check(mirrorAxis === undefined, 'mirrorAxis requires mirrorOf');
    }
    return item;
  });
  for (const item of bom) {
    if (item.mirrorOf) {
      const target = bom.find(p => p.id === item.mirrorOf);
      check(target && !target.mirrorOf, 'mirrorOf must reference a primary BOM part');
      check(!item.surfaceType || !target.surfaceType || item.surfaceType === target.surfaceType,
        'mirrorOf surfaceType mismatch');
      if (item.dimensions && target.dimensions) {
        check(item.dimensions.every((d, idx) => Math.abs(d - target.dimensions[idx]) <= Math.max(1e-3, 0.05 * target.dimensions[idx])),
          'mirrorOf dimensions mismatch');
      }
      if (item.size !== undefined && target.size !== undefined) {
        check(Math.abs(item.size - target.size) <= Math.max(1e-3, 0.05 * target.size), 'mirrorOf size mismatch');
      }
    }
  }
  check(images && typeof images === 'object' && !Array.isArray(images), 'images');
  const keys = Object.keys(images).sort();
  const allowed = stage === 'bom' ? [] : stage === 'part_design' ? ['design'] : stage === 'part_views' ? partViewDirections : directions;
  check((stage === 'bom' || keys.length) && keys.every(k => allowed.includes(k)), 'image roles');
  if (manifest.wholeViewProtocol!==undefined) check(stage==='whole_views' && manifest.wholeViewProtocol===1 &&
    ['front','left','top','back','right'].every(k=>keys.includes(k)), 'whole view set');
  return {parent,parents:lineage,stage,partId,partName,parts:bom,
    ...(manifest.wholeViewProtocol && {wholeViewProtocol:manifest.wholeViewProtocol}),
    ...(bomDims !== undefined ? {dimensions:bomDims} : {}),
    ...(units !== undefined ? {units} : {}),
    summary,
    images:Object.fromEntries(keys.map(k => [k,`ref_${k}.png`]))};
}

function receipt(id, createdBy, createdAt, meta, resources, parentHashes) {
  text(createdBy,'run');
  check(typeof createdAt === 'string' && new Date(createdAt).toISOString() === createdAt, 'timestamp');
  // Content fingerprint is stable across runs; receipt digest also binds provenance.
  const {stage,partId,partName,parts,dimensions,units} = meta;
  const fingerprint = digest({stage,partId,partName,parts,
    ...(dimensions !== undefined ? {dimensions} : {}),
    ...(units !== undefined ? {units} : {}),
    resources});
  const record = {id,...meta,createdBy,createdAt,resources,parentHashes,fingerprint};
  return {...record,sha256:digest(record)};
}

async function image(root, name) {
  check(typeof name === 'string' && /\.png$/i.test(name), 'PNG filename');
  const bytes = await readRegular(root,name,64 * 1024 * 1024);
  validatePng(bytes);
  return bytes;
}

// Shared ancestors are verified once per operation. Reject cycles, including forged receipts.
async function verifyParents(root, parents, seen = new Map()) {
  const hashes = {};
  for (const id of parents) hashes[id] = (await verify(root,id,seen)).sha256;
  return hashes;
}
async function verify(root, id, seen) {
  checkId(id);
  check(!(await isRolledBackCheckpoint(root, id)), 'checkpoint was rolled back');
  if (seen.has(id)) {
    check(seen.get(id), 'parent cycle');
    return seen.get(id);
  }
  seen.set(id,null);
  try {
    const folder = await directory(path.join(root,id));
    check(path.relative(root,folder) === id, 'checkpoint folder');
    const rawBytes = await readRegular(folder,'receipt.json',maxReceipt);
    const raw = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/, ''));
    const meta = metadata(raw,raw.parent,true);
    check(raw.id === id && isDeepStrictEqual(raw.images,meta.images), 'checkpoint identity or filenames');
    const resources = {};
    for (const name of Object.values(meta.images)) resources[name] = hash(await image(folder,name));
    const parentHashes = await verifyParents(root,meta.parents,seen);
    const expected = receipt(id,raw.createdBy,raw.createdAt,meta,resources,parentHashes);
    check(isDeepStrictEqual(raw,expected), 'receipt or image changed');
    for (const p of expected.parts) {
      if (p.placement?.scale !== undefined) p.placement.scale = normalizePlacementScale(p.placement.scale);
    }
    seen.set(id,expected);
    return expected;
  } catch (err) {
    if (seen.get(id) === null) seen.delete(id);
    throw err;
  }
}

export function validateArtifactMetadata(raw) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'manifest');
  const parent = raw.parent === undefined ? null : raw.parent;
  const meta = metadata(raw, parent);
  if (raw.images !== undefined) check(isDeepStrictEqual(raw.images, meta.images), 'image filenames');
  return meta;
}

export async function artifactCheckpoint(dir,id,seen=new Map()) {
  return verify(await directory(dir),id,seen);
}

export async function recordArtifact(dir,run,manifest,{parent=null,baseDir=dir,seen=new Map(),preallocatedId=null}={}) {
  const meta = metadata(manifest,parent);
  const sources = {...manifest.images};
  const root = await directory(dir);
  const parentHashes = await verifyParents(root,meta.parents,seen);
  const base = meta.stage === 'bom' ? null : await directory(baseDir);
  const id = preallocatedId ?? randomUUID();
  checkId(id);
  const folder = path.join(root,id);
  await fs.mkdir(folder,{mode:0o700});
  try {
    const resources = {};
    for (const [role,name] of Object.entries(meta.images)) {
      const bytes = await image(base,sources[role]);
      resources[name] = hash(bytes);
      await fs.writeFile(path.join(folder,name),bytes,{flag:'wx'});
    }
    const record = receipt(id,run,new Date().toISOString(),meta,resources,parentHashes);
    const data = JSON.stringify(record,null,2);
    check(Buffer.byteLength(data) <= maxReceipt, 'receipt size');
    const tmp = path.join(folder,'.receipt.tmp');
    await fs.writeFile(tmp,data,{flag:'wx'});
    await fs.rename(tmp,path.join(folder,'receipt.json'));
    seen.set(id,record);
    return record;
  } catch (error) {
    try {
      await fs.rm(folder,{recursive:true});
    } catch (rmErr) {
      if (rmErr?.code !== 'ENOENT') {
        await fs.mkdir(path.join(root, ROLLED_BACK_DIR), {recursive: true}).catch(() => {});
        await fs.writeFile(path.join(root, ROLLED_BACK_DIR, id), new Date().toISOString()).catch(() => {});
        if (error && typeof error === 'object') {
          error.cleanupErrors = [...(Array.isArray(error.cleanupErrors) ? error.cleanupErrors : []), rmErr];
        }
      }
    }
    throw error;
  }
}
