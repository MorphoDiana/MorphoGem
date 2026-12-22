// Agent's immutable 2D checkpoints. Selection and branch authorization belong to the caller.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {crc32, inflateSync} from 'node:zlib';
import {isDeepStrictEqual} from 'node:util';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const directions = ['front','left','right','back','top','bottom'];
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
function validatePng(buf) {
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

function metadata(manifest, parent) {
  const {stage,parts = [],images = {},parents = [],summary = ''} = manifest;
  check(['bom','whole_views','part_design','part_views'].includes(stage), 'stage');
  check(typeof summary === 'string' && Array.isArray(parents), 'summary or parents');
  if (parent !== null) checkId(parent);
  for (const id of parents) checkId(id);
  const lineage = [...new Set(parent === null ? parents : [parent,...parents])];
  const part = stage.startsWith('part_');
  const partId = part ? checkPartId(manifest.partId) : '';
  const partName = part ? text(manifest.partName,'partName') : '';
  check(Array.isArray(parts) && parts.length <= 64 && (stage === 'bom' ? parts.length > 0 : !parts.length), 'parts');
  const ids = new Set();
  const bom = parts.map(({id,name,description}) => {
    checkPartId(id);
    check(!ids.has(id) && (description === undefined || typeof description === 'string'), 'duplicate part or description');
    ids.add(id);
    return {id,name:text(name,'part name'),...(description === undefined ? {} : {description})};
  });
  check(images && typeof images === 'object' && !Array.isArray(images), 'images');
  const keys = Object.keys(images).sort();
  const allowed = stage === 'bom' ? [] : stage === 'part_design' ? ['design'] : directions;
  check((stage === 'bom' || keys.length) && keys.every(k => allowed.includes(k)), 'image roles');
  return {parent,parents:lineage,stage,partId,partName,parts:bom,summary,
    images:Object.fromEntries(keys.map(k => [k,`ref_${k}.png`]))};
}

function receipt(id, createdBy, createdAt, meta, resources, parentHashes) {
  text(createdBy,'run');
  check(typeof createdAt === 'string' && new Date(createdAt).toISOString() === createdAt, 'timestamp');
  // Content fingerprint is stable across runs; receipt digest also binds provenance.
  const {stage,partId,partName,parts} = meta;
  const fingerprint = digest({stage,partId,partName,parts,resources});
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
  if (seen.has(id)) {
    check(seen.get(id), 'parent cycle');
    return seen.get(id);
  }
  seen.set(id,null);
  const folder = await directory(path.join(root,id));
  check(path.relative(root,folder) === id, 'checkpoint folder');
  const raw = JSON.parse(await readRegular(folder,'receipt.json',maxReceipt));
  const meta = metadata(raw,raw.parent);
  check(raw.id === id && isDeepStrictEqual(raw.images,meta.images), 'checkpoint identity or filenames');
  const resources = {};
  for (const name of Object.values(meta.images)) resources[name] = hash(await image(folder,name));
  const parentHashes = await verifyParents(root,meta.parents,seen);
  const expected = receipt(id,raw.createdBy,raw.createdAt,meta,resources,parentHashes);
  check(isDeepStrictEqual(raw,expected), 'receipt or image changed');
  seen.set(id,expected);
  return expected;
}

export async function artifactCheckpoint(dir,id) {
  return verify(await directory(dir),id,new Map());
}

export async function recordArtifact(dir,run,manifest,{parent=null,baseDir=dir}={}) {
  const meta = metadata(manifest,parent);
  const sources = {...manifest.images};
  const root = await directory(dir);
  const parentHashes = await verifyParents(root,meta.parents);
  const base = meta.stage === 'bom' ? null : await directory(baseDir);
  const id = randomUUID(), folder = path.join(root,id);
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
    return record;
  } catch (error) {
    await fs.rm(folder,{recursive:true,force:true});
    throw error;
  }
}
