#!/usr/bin/env node
// MorphoGem In-App Specialist Worker Dispatcher CLI (called by Master Studio session)
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

function getFlag(args, name, fallback = '') {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

export function parseDispatchCliArgs(argv = process.argv.slice(2)) {
  const cmd = argv[0] || '';
  const originRaw = getFlag(argv, '--origin', '') || process.env.MORPHOGEM_ORIGIN || 'http://127.0.0.1:8766';
  const origin = originRaw.replace(/\/+$/, '');
  const locale = getFlag(argv, '--locale', 'zh-CN');
  const stage = getFlag(argv, '--stage', '');
  const targetsRaw = getFlag(argv, '--targets', '');
  const target = getFlag(argv, '--target', '');
  const task = getFlag(argv, '--task', '') || getFlag(argv, '--message', '');
  const model = getFlag(argv, '--model', '');
  const effort = getFlag(argv, '--effort', '');
  const hasNewFlag = argv.includes('--new-session');
  const hasReuseFlag = argv.includes('--reuse-session');
  const envFresh = process.env.MORPHOGEM_FRESH_WORKERS;
  const reuseSession = hasNewFlag
    ? false
    : hasReuseFlag
      ? true
      : envFresh === '0';
  const forceNewSession = !reuseSession;
  const maxIterRaw = Number(getFlag(argv, '--max-iter', ''));
  const maxIterations = Number.isFinite(maxIterRaw) && maxIterRaw > 0 ? Math.round(maxIterRaw) : undefined;

  const targetNodeIds = targetsRaw
    ? targetsRaw.split(',').map(s => s.trim()).filter(Boolean)
    : target
      ? [target.trim()]
      : null;

  return {
    cmd,
    origin,
    locale,
    stage,
    targetNodeIds,
    targetId: target || (targetNodeIds?.[0] || ''),
    task,
    model,
    effort,
    forceNewSession,
    reuseSession,
    maxIterations,
  };
}

async function requestJson(url, {method = 'GET', body = null} = {}) {
  const target = new URL(url);
  if (method === 'GET') {
    const res = await fetch(target, {signal: AbortSignal.timeout(15000)});
    if (!res.ok) throw Error(`HTTP ${res.status} from ${target.pathname}`);
    return res.json();
  }
  // fetch/Undici stops waiting for the first response headers after ~300 s.
  // A worker can legitimately stay silent for much longer. Bound connection setup
  // only; the server owns task timeout/cancellation. Never replay a POST on EOF.
  const transport = target.protocol === 'https:' ? https : http;
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = transport.request(target, {
      method, agent: false, timeout: 0,
      headers: {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length},
    });
    const connectTimer = setTimeout(() => req.destroy(Error('Connection timed out')), 15000);
    const connected = () => clearTimeout(connectTimer);
    const interrupted = err => {
      connected();
      reject(Error(`${err.message}. Check agy-dispatch-cli.mjs status before retrying; the worker may still be running. / 请先查 status，后台任务可能仍在运行，勿重复派发。`));
    };
    req.once('socket', socket => {
      if (socket.connecting) socket.once(transport === https ? 'secureConnect' : 'connect', connected);
      else connected();
      socket.setKeepAlive(true, 30000);
    });
    req.once('error', interrupted);
    req.once('response', async res => {
      connected();
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = Error(data?.error || `HTTP ${res.statusCode} from ${target.pathname}`);
          err.statusCode = res.statusCode;
          err.payload = data;
          reject(err);
        } else resolve(data);
      } catch (err) { interrupted(err); }
    });
    req.end(payload);
  });
}

export async function runDispatchCliCommand(parsed) {
  const {cmd, origin, locale, stage, targetNodeIds, targetId, task, model, effort, forceNewSession, reuseSession, maxIterations} = parsed;

  if (cmd === 'status') {
    const summary = await requestJson(`${origin}/api/agy/graph-summary`);
    return summary;
  }

  if (cmd === 'dispatch') {
    if (!stage) {
      throw Error('Missing required --stage <split|views|clay|uv_coloring|scoring>');
    }
    const body = {
      stage,
      targetNodeIds,
      userMessage: task,
      forceNewSession,
      reuseSession,
      locale,
      dispatchedBy: 'master',
    };
    if (model) body.model = model;
    if (effort) body.effort = effort;
    const out = await requestJson(`${origin}/api/agy/dispatch`, {
      method: 'POST',
      body,
    });
    return {
      ok: Boolean(out.ok),
      dispatchId: out.dispatchId || null,
      autoReviewId: out.autoReviewId || null,
      stage: out.stage,
      model: out.model || null,
      freshSession: Boolean(out.freshSession),
      durationMs: out.durationMs ?? null,
      conversationId: out.session?.conversationId || null,
      turnCount: out.session?.turnCount || 0,
      targetNodeIds: out.session?.targetNodeIds || targetNodeIds || [],
      summary: out.summary || out.session?.lastResponse || '',
      scoreResults: out.scoreResults || null,
      graphSummary: out.graphSummary || null,
    };
  }

  if (cmd === 'closed-loop') {
    const out = await requestJson(`${origin}/api/agy/run-closed-loop`, {
      method: 'POST',
      body: {
        targetNodeId: targetId || '',
        maxIterations,
        userMessage: task,
        forceNewSession: true,
        locale,
        dispatchedBy: 'master',
      },
    });
    return out;
  }

  throw Error(
    'Usage:\n' +
    '  node scripts/agy-dispatch-cli.mjs status [--origin <url>]\n' +
    '  node scripts/agy-dispatch-cli.mjs dispatch --stage <split|views|clay|uv_coloring|scoring> [--targets <id1,id2>] [--task "<brief>"] [--new-session|--reuse-session] [--locale zh-CN|en] [--origin <url>]\n' +
    '  node scripts/agy-dispatch-cli.mjs closed-loop --target <model_or_scorer_id> [--max-iter 5] [--locale zh-CN|en] [--origin <url>]'
  );
}

async function main() {
  const parsed = parseDispatchCliArgs(process.argv.slice(2));
  const out = await runDispatchCliCommand(parsed);
  console.log(JSON.stringify(out, null, 2));
}

if (
  import.meta.url === `file:///${(process.argv[1] || '').replace(/\\/g, '/')}` ||
  path.resolve(process.argv[1] || '') === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch(err => {
    console.error(JSON.stringify({
      ok: false,
      error: err?.message || String(err),
      statusCode: err?.statusCode || null,
      payload: err?.payload || null,
    }));
    process.exitCode = 1;
  });
}
