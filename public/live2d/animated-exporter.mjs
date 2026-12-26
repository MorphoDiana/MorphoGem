// MorphoGem Pure-Browser Transparent Animation & Snapshot Exporter (pure ESM)
// Supports:
//  - Transparent Animated WebP (RFC 9649 RIFF + VP8X + ANIM + ANMF muxer; pure bytes testable in Node)
//  - Transparent PNG Sprite Sheet + JSON Frame Atlas (packaged via vendored fflate.module.js)
//  - Transparent WebM Video (MediaRecorder VP9/VP8)
//  - High-Res Transparent Single-Frame PNG Snapshot

import { strToU8, zipSync } from '../vendor/fflate.module.js';

const MAX_SHEET_EDGE = 4096;

/* ---- Pure-byte RFC 9649 Animated WebP RIFF Muxer (zero DOM deps, Node-testable) ---- */

function readFourCC(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function makeRiffChunk(fourCC, payload) {
  const paddedLen = payload.length + (payload.length & 1);
  const out = new Uint8Array(8 + paddedLen);
  for (let i = 0; i < 4; i++) out[i] = fourCC.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, 8);
  return out;
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function writeUint24LE(target, offset, value) {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >> 8) & 0xff;
  target[offset + 2] = (value >> 16) & 0xff;
}

/**
 * Extract the image bitstream chunks (`ALPH` + `VP8 ` or `VP8L`) from a still WebP file buffer.
 */
export function extractWebpImageChunks(webpBytes) {
  const u8 = webpBytes instanceof Uint8Array ? webpBytes : new Uint8Array(webpBytes);
  if (u8.length < 12 || readFourCC(u8, 0) !== 'RIFF' || readFourCC(u8, 8) !== 'WEBP') {
    throw new Error('Invalid WebP frame buffer (missing RIFF/WEBP header)');
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let alphaChunk = null;
  let imgChunk = null;
  let offset = 12;
  while (offset + 8 <= u8.length) {
    const id = readFourCC(u8, offset);
    const size = dv.getUint32(offset + 4, true);
    if (offset + 8 + size > u8.length) {
      throw new Error(`Truncated WebP chunk "${id}"`);
    }
    const payload = u8.subarray(offset + 8, offset + 8 + size);
    if (id === 'ALPH') alphaChunk = makeRiffChunk(id, payload);
    else if (id === 'VP8 ' || id === 'VP8L') imgChunk = makeRiffChunk(id, payload);
    offset += 8 + size + (size & 1);
  }
  if (!imgChunk) {
    throw new Error('WebP frame contains neither VP8 nor VP8L bitstream');
  }
  return alphaChunk ? concatBytes([alphaChunk, imgChunk]) : imgChunk;
}

/**
 * Mux an array of still WebP frame buffers `{ bytes: Uint8Array, delayMs: number }[]`
 * into a standards-compliant RFC 9649 transparent Animated WebP Uint8Array.
 */
export function muxAnimatedWebp(webpFrames, width, height, { loopCount = 0 } = {}) {
  if (!Array.isArray(webpFrames) || !webpFrames.length) {
    throw new Error('No WebP frames provided to muxAnimatedWebp');
  }
  if (width < 1 || height < 1) {
    throw new Error('Invalid Animated WebP dimensions');
  }

  // VP8X extended header: bit 4 (0x10) = Alpha, bit 1 (0x02) = Animation
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x10 | 0x02;
  writeUint24LE(vp8x, 4, width - 1);
  writeUint24LE(vp8x, 7, height - 1);

  // ANIM chunk: 4-byte BGRA background (0,0,0,0 transparent) + 2-byte loop count
  const anim = new Uint8Array(6);
  new DataView(anim.buffer).setUint16(4, loopCount & 0xffff, true);

  const chunks = [makeRiffChunk('VP8X', vp8x), makeRiffChunk('ANIM', anim)];

  for (const frame of webpFrames) {
    const bitstream = extractWebpImageChunks(frame.bytes);
    const anmfHeader = new Uint8Array(16);
    // Frame X/2 = 0, Frame Y/2 = 0
    writeUint24LE(anmfHeader, 6, width - 1);
    writeUint24LE(anmfHeader, 9, height - 1);
    writeUint24LE(anmfHeader, 12, Math.max(1, Math.round(frame.delayMs ?? 42)));
    // Flags: bit 1 (do not blend = replace) + bit 0 (dispose to background) => 0x03 (no ghosting)
    anmfHeader[15] = 0x03;
    chunks.push(makeRiffChunk('ANMF', concatBytes([anmfHeader, bitstream])));
  }

  const body = concatBytes(chunks);
  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  new DataView(header.buffer).setUint32(4, 4 + body.length, true);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"
  return concatBytes([header, body]);
}

/* ---- Browser Canvas Helpers ---- */

export function rgbaFrameToCanvas(frame) {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas2D context unavailable');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height), 0, 0);
  return canvas;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) reject(new Error(`Browser failed to encode ${type}`));
      else resolve(blob);
    }, type, quality);
  });
}

let cachedWebpSupport = null;
export function supportsNativeWebpEncode() {
  if (cachedWebpSupport) return cachedWebpSupport;
  cachedWebpSupport = (async () => {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    c.getContext('2d')?.fillRect(0, 0, 1, 1);
    const blob = await new Promise(r => c.toBlob(r, 'image/webp', 0.9));
    return Boolean(blob && blob.type === 'image/webp');
  })().catch(() => false);
  return cachedWebpSupport;
}

/**
 * Encode captured straight-RGBA frames into a transparent Animated WebP Blob.
 * capturedFrames: Array<{ data: Uint8ClampedArray, width: number, height: number, delayMs?: number }>
 */
export async function encodeAnimatedWebp(capturedFrames, { quality = 0.9, fps = 24, loopCount = 0, onProgress = null } = {}) {
  if (!capturedFrames?.length) throw new Error('No frames captured');
  if (!(await supportsNativeWebpEncode())) {
    throw new Error('This browser does not support native WebP canvas encoding. Try PNG Sprite Sheet or WebM.');
  }
  const { width, height } = capturedFrames[0];
  const encodedFrames = [];
  const defaultDelay = Math.max(1, Math.round(1000 / Math.max(1, fps)));

  for (let i = 0; i < capturedFrames.length; i++) {
    const f = capturedFrames[i];
    const canvas = rgbaFrameToCanvas(f);
    const blob = await canvasToBlob(canvas, 'image/webp', quality);
    if (blob.type !== 'image/webp') {
      throw new Error('Browser fell back from image/webp encoding');
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    encodedFrames.push({ bytes, delayMs: f.delayMs ?? defaultDelay });
    onProgress?.((i + 1) / capturedFrames.length);
    if ((i & 3) === 3) await new Promise(r => setTimeout(r, 0));
  }

  const muxed = muxAnimatedWebp(encodedFrames, width, height, { loopCount });
  return new Blob([muxed], { type: 'image/webp' });
}

function computeSpriteSheetLayout(count, width, height) {
  let best = { cols: 1, rows: count, scale: 0, side: Infinity };
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const scale = Math.min(1, MAX_SHEET_EDGE / (cols * width), MAX_SHEET_EDGE / (rows * height));
    const side = Math.max(cols * width, rows * height);
    if (scale > best.scale || (scale === best.scale && side < best.side)) {
      best = { cols, rows, scale, side };
    }
  }
  return {
    cols: best.cols,
    rows: best.rows,
    cellW: Math.max(1, Math.floor(width * best.scale)),
    cellH: Math.max(1, Math.floor(height * best.scale)),
  };
}

/**
 * Export captured transparent RGBA frames as a PNG Sprite Sheet + JSON Frame Atlas inside a ZIP Blob.
 */
export async function exportSpriteSheetZip(capturedFrames, { baseName = 'avatar', fps = 24, onProgress = null } = {}) {
  if (!capturedFrames?.length) throw new Error('No frames captured');
  const { width, height } = capturedFrames[0];
  const { cols, rows, cellW, cellH } = computeSpriteSheetLayout(capturedFrames.length, width, height);

  const sheet = document.createElement('canvas');
  sheet.width = cols * cellW;
  sheet.height = rows * cellH;
  const ctx = sheet.getContext('2d');
  if (!ctx) throw new Error('Canvas2D context unavailable');
  ctx.imageSmoothingQuality = 'high';

  const defaultDelay = Math.max(1, Math.round(1000 / Math.max(1, fps)));
  const framesMeta = [];
  for (let i = 0; i < capturedFrames.length; i++) {
    const x = (i % cols) * cellW;
    const y = Math.floor(i / cols) * cellH;
    ctx.drawImage(rgbaFrameToCanvas(capturedFrames[i]), x, y, cellW, cellH);
    framesMeta.push({
      filename: `frame_${String(i).padStart(3, '0')}`,
      frame: { x, y, w: cellW, h: cellH },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: cellW, h: cellH },
      sourceSize: { w: cellW, h: cellH },
      duration: capturedFrames[i].delayMs ?? defaultDelay,
    });
    onProgress?.((i + 1) / capturedFrames.length);
    if ((i & 3) === 3) await new Promise(r => setTimeout(r, 0));
  }

  const pngBlob = await canvasToBlob(sheet, 'image/png');
  const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
  const imageName = `${baseName}-spritesheet.png`;
  const atlasJson = {
    meta: {
      app: 'MorphoGem 2.5D Studio',
      image: imageName,
      format: 'RGBA8888',
      size: { w: sheet.width, h: sheet.height },
      scale: '1',
      fps,
      loop: true,
      frameCount: capturedFrames.length,
    },
    frames: framesMeta,
  };

  const zipped = zipSync({
    [imageName]: [pngBytes, { level: 0 }],
    [`${baseName}-atlas.json`]: strToU8(JSON.stringify(atlasJson, null, 2)),
  });

  return {
    blob: new Blob([zipped], { type: 'application/zip' }),
    pngBlob,
    atlasJson,
    filename: `${baseName}-spritesheet.zip`,
    width: sheet.width,
    height: sheet.height,
    frameCount: capturedFrames.length,
  };
}

/**
 * Record transparent WebM video (VP9 alpha when supported) directly from a live WebGL2 canvas.
 */
export async function exportWebmVideo(canvas, { durationMs = 3000, fps = 30, onProgress = null } = {}) {
  if (typeof MediaRecorder === 'undefined' || typeof canvas.captureStream !== 'function') {
    throw new Error('MediaRecorder or canvas.captureStream is unsupported in this browser.');
  }

  const mimeCandidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const mimeType = mimeCandidates.find(m => MediaRecorder.isTypeSupported(m)) || '';
  if (!mimeType) {
    throw new Error('No supported WebM video codec found in MediaRecorder.');
  }

  const stream = canvas.captureStream(fps);
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: 6_000_000,
  });

  const chunks = [];
  recorder.ondataavailable = ev => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = ev => reject(ev.error || new Error('WebM recording error'));
  });

  const startTime = performance.now();
  const progressTimer = setInterval(() => {
    const ratio = Math.min(0.99, (performance.now() - startTime) / Math.max(100, durationMs));
    onProgress?.(ratio);
  }, 80);

  recorder.start(100);
  await new Promise(r => setTimeout(r, durationMs));
  if (recorder.state !== 'inactive') recorder.stop();
  await stopped;
  clearInterval(progressTimer);
  stream.getTracks().forEach(t => t.stop());
  onProgress?.(1);

  return {
    blob: new Blob(chunks, { type: mimeType }),
    mimeType,
  };
}

/**
 * Export a single straight-RGBA frame as a crisp transparent PNG Blob.
 */
export async function exportSinglePngSnapshot(frame) {
  const canvas = rgbaFrameToCanvas(frame);
  return canvasToBlob(canvas, 'image/png');
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
