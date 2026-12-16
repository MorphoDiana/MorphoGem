#!/usr/bin/env node
// MorphoGem In-App Specialist Worker Dispatcher CLI (called by Master Studio session)
import {fileURLToPath} from 'node:url';
import path from 'node:path';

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
  const targetUrl = new URL(url);
  const headers = {host: targetUrl.host};
  const init = {method, headers};
  if (body !== null) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(targetUrl, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = Error(data?.error || `HTTP ${res.status} from ${targetUrl.pathname}`);
    err.statusCode = res.status;
    err.payload = data;
    throw err;
  }
  return data;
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
