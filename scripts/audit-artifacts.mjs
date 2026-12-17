import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {atomicWrite, findVisionPython} from '../server-blender.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {generateBboxLocatorAndCrop as crop, generateSplitAuditBoard as split, generateViewsAuditBoardAndMetrics as views} from './mask-and-ratio-guides.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprints = paths => Promise.all(paths.map(async file => hash(await fs.readFile(file))));
const generators = ['prepare_guides.py', 'mask-and-ratio-guides.mjs', 'audit-artifacts.mjs'].map(name => new URL(name, import.meta.url));

// Sidecars stay in work/, never in .mgem. Revalidate both the inputs and outputs:
// worker files can be edited outside this process. Never reuse a visual verdict.
async function artifact(options, inputs, outputs, generate, restore) {
  const sidecar = `${outputs[0]}.cache.json`;
  const key = hash(JSON.stringify([options, await fingerprints([...generators, ...inputs])]));
  try {
    const saved = JSON.parse(await fs.readFile(sidecar, 'utf8'));
    if (key === saved.key && JSON.stringify(saved.hashes) === JSON.stringify(await fingerprints(outputs))) {
      return await restore();
    }
  } catch { /* absent, corrupt or incomplete: rebuild */ }
  const result = await generate(options);
  if (result && (typeof result === 'string' || result.ok || result.cropPath || result.locatorPath)) {
    await atomicWrite(sidecar, JSON.stringify({key, hashes: await fingerprints(outputs)}));
  }
  return result;
}

const styleScript = fileURLToPath(new URL('style_reference.py', import.meta.url));
export function measureStyle(reference, views, out) {
  const read = async () => {
    const data = JSON.parse(await fs.readFile(out, 'utf8'));
    if (!data.ok || !data.profile || !Object.keys(views).every(k => data.views?.[k])) {
      throw Error('Incomplete style comparison / 画风对照数据不完整');
    }
    return data;
  };
  return artifact({reference, views}, [styleScript, reference, ...Object.values(views)], [out], async () => {
    const python = await findVisionPython();
    await promisify(execFile)(python, [styleScript, '--reference', reference, '--views-json', JSON.stringify(views), '--out', out],
      {windowsHide:true, timeout:90000, env:{...process.env, PYTHONUTF8:'1'}});
    return read();
  }, read);
}

export function generateBboxLocatorAndCrop(o) {
  return artifact(o, [o.sourcePath], [o.outCropPath, o.outLocatorPath].filter(Boolean), crop,
    () => ({cropPath: o.outCropPath, locatorPath: o.outLocatorPath}));
}

export function generateSplitAuditBoard(o) {
  return artifact(o, [o.sourcePath, o.designPath, ...Object.values(o.guideViews)], [o.outBoardPath], split, () => o.outBoardPath);
}

export function cachedViews(o, signatures) {
  // Store the original Python output separately from the signed CLI report.
  const raw = `${o.outMetricsPath}.raw.json`;
  const params = {...o, outMetricsPath: raw};
  return artifact({...params, signatures}, [...Object.values(o.viewsMap), ...(o.designPath ? [o.designPath] : [])],
    [o.outBoardPath, raw], async () => ({...await views(params), cacheHit: false}), async () => {
      const metrics = JSON.parse(await fs.readFile(raw, 'utf8'));
      return {metrics, quantScore: metrics.quant_score_pct, autoDefects: metrics.auto_defects,
        suspectViews: metrics.suspect_views, boardPath: o.outBoardPath, cacheHit: true};
    });
}

export async function commitProject(src, dest, original, bytes) {
  // The worker slot serializes normal dispatches. Reject stale snapshots, including
  // competing CLI writers, rather than replacing a more recent branch's work.
  if (src !== dest) return atomicWrite(dest, bytes);
  const lock = `${dest}.write-lock`;
  const handle = await fs.open(lock, 'wx').catch(err => {
    if (err.code === 'EEXIST') throw Error('Project is being written; retry / 工程正在写入，请稍后重试');
    throw err;
  });
  try {
    if (!(await fs.readFile(src)).equals(original)) throw Error('Project changed; retry / 工程已更改，请重新读取后重试');
    await atomicWrite(dest, bytes);
  } finally {
    await handle.close();
    await fs.unlink(lock);
  }
}
