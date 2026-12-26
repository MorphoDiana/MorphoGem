import fs from 'node:fs/promises';
import {crc32, inflateRawSync} from 'node:zlib';

export function listZipEntryNamesFromFile(filePath, {maxEntries = 100000} = {}) {
  return scanDirectory(filePath, maxEntries);
}

// Metadata only. Opening a project still validates the complete archive and document hashes.
export function readZipEntryFromFile(filePath, name, maxBytes) {
  return scanDirectory(filePath, 2048, {name, maxBytes});
}

export function findZipEocdOffset(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let off = buf.length - 22; off >= minOffset; off -= 1) {
    if (buf.readUInt32LE(off) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(off + 20);
      if (off + 22 + commentLen === buf.length) return off;
    }
  }
  return -1;
}

export function readUInt64AsSafeNumber(buf, offset, label) {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw Error(`ZIP64 字段超出安全整数范围：${label}`);
  }
  return Number(val);
}

async function scanDirectory(filePath, maxEntries, target) {
  let fh = null;
  try {
    fh = await fs.open(filePath, 'r');
    const st = await fh.stat();
    const size = st.size;
    if (!st.isFile() || !Number.isSafeInteger(size) || size < 22) return null;
    let tail;
    const read = async (pos, length) => {
      if (pos < 0 || pos > size - length) throw Error('Invalid ZIP range');
      if (tail && pos >= start) return tail.subarray(pos - start, pos - start + length);
      const buf = Buffer.alloc(length);
      for (let off = 0; off < length;) {
        const {bytesRead} = await fh.read(buf, off, length - off, pos + off);
        if (!bytesRead) throw Error('Truncated ZIP');
        off += bytesRead;
      }
      return buf;
    };
    // Leave room for the ZIP64 locator before a maximum-length EOCD comment.
    const start = Math.max(0, size - 65557 - 20);
    tail = await read(start, size - start);
    const end = findZipEocdOffset(tail);
    if (end < 0 || tail.readUInt32LE(end + 4) !== 0) return null;
    const diskCount = tail.readUInt16LE(end + 8);
    let totalEntries = tail.readUInt16LE(end + 10);
    let cdSize = tail.readUInt32LE(end + 12);
    let cdOffset = tail.readUInt32LE(end + 16);
    let boundary = start + end;
    const loc = end - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
      if (tail.readUInt32LE(loc + 4) !== 0 || tail.readUInt32LE(loc + 16) !== 1) return null;
      boundary = readUInt64AsSafeNumber(tail, loc + 8, 'offset');
      if (boundary > start + loc - 56) return null;
      const z = await read(boundary, 56);
      if (z.readUInt32LE(0) !== 0x06064b50 || z.readBigUInt64LE(16) !== 0n ||
          readUInt64AsSafeNumber(z, 4, 'size') !== start + loc - boundary - 12 ||
          z.readBigUInt64LE(24) !== z.readBigUInt64LE(32)) return null;
      const merge = (value, sentinel, field) => {
        const actual = readUInt64AsSafeNumber(z, field, 'directory');
        if (value !== sentinel && value !== actual) throw Error('Conflicting ZIP64 fields');
        return actual;
      };
      merge(diskCount, 0xffff, 32);
      totalEntries = merge(totalEntries, 0xffff, 32);
      cdSize = merge(cdSize, 0xffffffff, 40);
      cdOffset = merge(cdOffset, 0xffffffff, 48);
    } else if (diskCount !== totalEntries || totalEntries === 0xffff ||
               cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      return null;
    }
    if (!Number.isSafeInteger(maxEntries) || totalEntries > Math.min(maxEntries, 100000) ||
        cdSize > 16 * 1024 * 1024 || cdSize < totalEntries * 47 || cdOffset !== boundary - cdSize) return null;
    const cdBuf = await read(cdOffset, cdSize);

    const names = [];
    let entry;
    let cursor = 0;
    while (cursor < cdSize) {
      if (names.length >= totalEntries || cursor > cdSize - 46 ||
          cdBuf.readUInt32LE(cursor) !== 0x02014b50 || cdBuf.readUInt16LE(cursor + 34)) return null;
      const nameLen = cdBuf.readUInt16LE(cursor + 28);
      const extraLen = cdBuf.readUInt16LE(cursor + 30);
      const commentLen = cdBuf.readUInt16LE(cursor + 32);
      const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
      if (!nameLen || nameLen > 4096 || recordEnd <= cursor || recordEnd > cdSize) return null;
      const local = cdBuf.readUInt32LE(cursor + 42);
      if (local !== 0xffffffff && local > cdOffset - 30 - nameLen) return null;
      const name = cdBuf.toString('utf8', cursor + 46, cursor + 46 + nameLen);
      if (name.includes('\0')) return null;
      if (target && name === target.name) {
        if (entry) return null; // Ambiguous names require the original archive reader.
        entry = cdBuf.subarray(cursor, recordEnd);
      }
      names.push(name);
      cursor = recordEnd;
    }
    if (names.length !== totalEntries) return null;
    if (!target) return names;
    if (!entry) return null;

    // Only use ordinary, unencrypted entries whose local header and directory agree.
    // Unsupported layouts (including ZIP64 entry offsets) use the caller's full reader.
    const flags = entry.readUInt16LE(8), method = entry.readUInt16LE(10);
    const compressed = entry.readUInt32LE(20), original = entry.readUInt32LE(24);
    const offset = entry.readUInt32LE(42), nameLen = entry.readUInt16LE(28);
    if ((flags & ~0x0806) || ![0, 8].includes(method) || compressed > target.maxBytes ||
        original > target.maxBytes || offset > cdOffset - 30 - nameLen) return null;
    const header = await read(offset, 30 + nameLen);
    if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(26) !== nameLen ||
        !header.subarray(30).equals(entry.subarray(46, 46 + nameLen)) ||
        !header.subarray(6, 26).equals(entry.subarray(8, 28))) return null;
    const dataStart = offset + header.length + header.readUInt16LE(28);
    if (dataStart > cdOffset - compressed) return null;
    const payload = await read(dataStart, compressed);
    const bytes = method === 8 ? inflateRawSync(payload, {maxOutputLength: target.maxBytes}) : payload;
    if (bytes.length !== original || crc32(bytes) !== entry.readUInt32LE(16)) return null;
    return bytes;
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}
