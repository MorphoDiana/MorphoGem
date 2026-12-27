#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TripoController } from './src/tripo-controller.mjs';
import { runSegmentation, saveSegmentation, runSmartUvOnly, runRetexture, runRigging } from './src/tripo-postprocess.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DAEMON_STATE_FILE = process.env.TRIPO_DAEMON_STATE_FILE
  ? path.resolve(process.env.TRIPO_DAEMON_STATE_FILE)
  : path.join(__dirname, '.daemon-state.json');

const IDLE_TIMEOUT_MS = 45 * 60 * 1000; // 45 min auto-shutdown (disabled in embedded desktop mode)

export function createTripoDispatcher(controller, { onStop } = {}) {
  const issued=new Set(),consumed=new Set(),receipts=new Map();
  const segmentSources=new Map();
  const workspace=fn=>controller.withWorkspace ? controller.withWorkspace(fn) : fn();
  function remember(result) {
    const {createdOpId,status,modelIds}=result;
    // A concurrent waiter may have finished while the current call was
    // reading progress. The first terminal receipt fixes the candidate set.
    if (receipts.has(createdOpId)) return receipts.get(createdOpId);
    if (status!=='succeeded' && status!=='failed') return result;
    if (status==='succeeded' && (!Array.isArray(modelIds) || !modelIds.length ||
        !modelIds.every(id=>typeof id==='string' && id.trim()) || new Set(modelIds).size!==modelIds.length)) {
      throw Error('OUTCOME_UNKNOWN');
    }
    const receipt=Object.freeze({...result,modelIds:Object.freeze(status==='succeeded'?[...modelIds]:[])});
    receipts.set(createdOpId,receipt);
    return receipt;
  }
  const selected=modelId=>remember({createdOpId:crypto.randomUUID(),status:'succeeded',modelIds:[modelId]});
  return async function dispatch(action, params = {}) {
    const {effectId,modelId,previousOpId}=params;
    const needsModel=['smart_uv','retexture','export','rig','segment','save_segment'].includes(action);
    if (needsModel || ['select_model','generate','upload_model'].includes(action)) {
      if (typeof effectId!=='string' || !effectId.trim() || issued.has(effectId)) throw Error('OUTCOME_UNKNOWN');
      if (needsModel) {
        if (params.filePath) throw Error('Separate upload intent required');
        if (!modelId || !receipts.get(previousOpId)?.modelIds?.includes(modelId) || consumed.has(previousOpId)) throw Error('OUTCOME_UNKNOWN');
        if (action==='save_segment' && !segmentSources.has(previousOpId)) throw Error('OUTCOME_UNKNOWN');
        consumed.add(previousOpId);
      }
      issued.add(effectId);
    }
    switch (action) {
      case 'ping': return { ok: true, pid: process.pid, embedded: Boolean(process.env.TRIPO_EMBEDDED === '1') };
      case 'status': return {...await controller.status(params),operationProtocol:1};
      case 'query_op':
      case 'query_effect': {
        const {createdOpId}=params;
        if (typeof createdOpId!=='string' || !createdOpId.trim()) throw Error('OUTCOME_UNKNOWN');
        const receipt=receipts.get(createdOpId)??await controller.queryOp({createdOpId});
        if (receipt?.createdOpId!==createdOpId || !['succeeded','failed'].includes(receipt.status))
          return {createdOpId,status:'unknown'};
        return {createdOpId,status:receipt.status};
      }
      case 'select_model': {
        const snap=await controller.status({maxAssets:0});
        const ready=snap.assets?.some(a=>a.status==='ready' && a.modelId===modelId) ||
          snap.exportReady && snap.url?.split(/[/?#]/).includes(modelId);
        if (!modelId || !ready && !await controller.selectModel?.(modelId)) throw Error('OUTCOME_UNKNOWN');
        return selected(modelId);
      }
      case 'generate': return controller.generate({...params,count:1,wait:false});
      case 'wait': {
        const {createdOpId}=params;
        if (typeof createdOpId!=='string' || !createdOpId.trim()) throw Error('OUTCOME_UNKNOWN');
        if (receipts.has(createdOpId)) return receipts.get(createdOpId);
        const result=await controller.waitForModels(params);
        if (result?.createdOpId!==createdOpId) throw Error('OUTCOME_UNKNOWN');
        return remember(result);
      }
      case 'export': {
        const result=await controller.exportModels({...params,format:params.format==='GLB'?'GLB':'FBX',modelIds:[modelId]});
        if (result.items?.length!==1 || result.items[0].modelId!==modelId) throw Error('OUTCOME_UNKNOWN');
        const downloadId=crypto.randomUUID();
        receipts.set(downloadId,{createdOpId:downloadId,status:'succeeded'});
        return {status:'succeeded',downloadId,export:result.items[0]};
      }
      case 'generate_and_export': throw Error('Separate operation intents required');
      case 'upload_model': return controller.uploadModel(params);
      case 'segment': {
        const submitted=await workspace(()=>runSegmentation(controller,params));
        if (!submitted?.createdOpId) throw Error('OUTCOME_UNKNOWN');
        segmentSources.set(submitted.createdOpId,modelId);
        return submitted;
      }
      case 'save_segment': {
        await workspace(()=>saveSegmentation(controller,modelId,segmentSources.get(previousOpId)));
        return selected(modelId);
      }
      case 'smart_uv': return workspace(()=>runSmartUvOnly(controller, params));
      case 'retexture': return workspace(()=>runRetexture(controller, params));
      case 'rig': return workspace(()=>runRigging(controller,params));
      case 'stop':
        if (onStop) setImmediate(() => onStop());
        return { stopped: true };
      default: throw new Error(`Unknown action: ${action}`);
    }
  };
}

/**
 * Starts an authenticated 127.0.0.1 RPC server for TripoController and writes `.daemon-state.json`.
 * Used both by standalone `daemon.mjs` and in-process inside the Electron Desktop app (`MorphoGem.exe`).
 */
export async function startTripoRpcDaemon({
  wsEndpoint,
  browserURL,
  embedded = false,
  idleTimeoutMs = embedded ? 0 : IDLE_TIMEOUT_MS,
  stateFile = DAEMON_STATE_FILE,
  extraStateFiles = [],
  onActivity,
  onRpcBusy,
  onBlocked,
  onUnblocked,
  onSelfStop,
} = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const controller = new TripoController({
    wsEndpoint,
    browserURL,
    embedded,
    onActivity,
    onBlocked,
    onUnblocked,
  });

  let idleTimer = null;
  const resetIdle = () => {
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => close(), idleTimeoutMs);
  };

  const allStateFiles = [stateFile, ...extraStateFiles].filter(Boolean).map(f => path.resolve(f));

  async function close() {
    if (idleTimer) clearTimeout(idleTimer);
    const closed = new Promise(resolve => srv.close(resolve));
    srv.closeIdleConnections?.();
    srv.closeAllConnections?.();
    for (const f of allStateFiles) {
      try { await fs.rm(f, { force: true }); } catch { /* ignore */ }
    }
    let timer;
    try {
      await Promise.race([
        controller.disconnect(),
        new Promise(resolve => { timer = setTimeout(resolve, 500); }),
      ]);
    } catch { /* The browser may already have exited. */ }
    finally { clearTimeout(timer); }
    await closed;
    onSelfStop?.();
  }

  const dispatch = createTripoDispatcher(controller, {
    onStop: embedded ? null : () => close(),
  });

  let activeRpcCount = 0;
  const setRpcBusyDelta = (delta) => {
    const prev = activeRpcCount;
    activeRpcCount = Math.max(0, activeRpcCount + delta);
    if (prev === 0 && activeRpcCount > 0) {
      try { onRpcBusy?.(true); } catch { /* ignore */ }
    } else if (prev > 0 && activeRpcCount === 0) {
      try { onRpcBusy?.(false); } catch { /* ignore */ }
    }
  };

  const srv = http.createServer(async (req, res) => {
    resetIdle();
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers['x-tripo-token'] !== token) return send(403, { error: 'Forbidden' });
    if (req.method !== 'POST' || req.url !== '/rpc') return send(404, { error: 'Not found' });
    let trackBusy = false;
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const { action, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      trackBusy = action !== 'ping' && action !== 'stop';
      if (trackBusy) setRpcBusyDelta(1);
      const result = await dispatch(action, params);
      send(200, { ok: true, result });
    } catch (err) {
      send(500, { ok: false, error: err?.message || String(err) });
    } finally {
      if (trackBusy) setRpcBusyDelta(-1);
    }
  });

  srv.requestTimeout = 0;
  srv.headersTimeout = 0;
  srv.timeout = 0;
  srv.keepAliveTimeout = 65000;

  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });

  const { port } = srv.address();
  const payload = JSON.stringify({
    pid: process.pid,
    port,
    token,
    embedded,
    startedAt: new Date().toISOString(),
  }, null, 2);

  for (const f of allStateFiles) {
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, payload, 'utf8');
  }
  resetIdle();

  return { controller, port, token, stateFiles: allStateFiles, close,
    async dispatch(action,params) {
      setRpcBusyDelta(1);
      try { return await dispatch(action,params); }
      finally { setRpcBusyDelta(-1); }
    }
  };
}

if (import.meta.url === `file:///${(process.argv[1] || '').replace(/\\/g, '/')}` || path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const instance = await startTripoRpcDaemon({
    onSelfStop: () => process.exit(0),
  });
  const handleSig = () => {
    instance.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', handleSig);
  process.on('SIGTERM', handleSig);
}
