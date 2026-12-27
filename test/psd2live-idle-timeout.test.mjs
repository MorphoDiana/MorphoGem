// MorphoGem PSD2Live idle-heartbeat download timeout unit tests (node:test, zero network)
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

import {
  streamPsd2LiveAsset,
  createIdleTimeoutController,
  fetchOfficialPsd2LiveAsset,
} from '../server/server-node-graph.mjs';

const OFFICIAL_URL =
  'https://github.com/tsunehimatoi/psd2live/releases/download/v3.15.0/PSD2Live-3.15.0-windows-x64-headless.zip';

test('idle heartbeat timeout: steady slow chunks lasting longer than idleTimeoutMs complete cleanly', async () => {
  // Emit 6 chunks spaced 55ms apart => ~330ms total, well over idleTimeoutMs=140ms.
  const mockFetch = async (_url, {signal}) => {
    const stream = new ReadableStream({
      start(controller) {
        let count = 0;
        const onAbort = () => {
          try {
            controller.error(signal.reason || new Error('aborted'));
          } catch {}
        };
        signal.addEventListener('abort', onAbort, {once: true});
        const iv = setInterval(() => {
          if (signal.aborted) {
            clearInterval(iv);
            return;
          }
          count += 1;
          controller.enqueue(new Uint8Array([count, count + 1, count + 2, count + 3]));
          if (count >= 6) {
            clearInterval(iv);
            signal.removeEventListener('abort', onAbort);
            controller.close();
          }
        }, 55);
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({'content-length': '24'}),
      body: stream,
    };
  };

  const {response, idleTimeout} = await fetchOfficialPsd2LiveAsset(OFFICIAL_URL, {
    expectedTag: 'v3.15.0',
    expectedAssetName: 'PSD2Live-3.15.0-windows-x64-headless.zip',
    idleTimeoutMs: 140,
    fetchImpl: mockFetch,
  });

  let total = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      idleTimeout.touch();
      total += value.byteLength;
    }
  } finally {
    idleTimeout.clear();
  }

  assert.equal(total, 24);
  assert.equal(idleTimeout.isTimedOut(), false);
});

test('a pending PSD2Live download times out even when it is the last work in the process', () => {
  const moduleUrl=new URL('../server/server-node-graph.mjs',import.meta.url).href;
  const script=`
    import {createIdleTimeoutController} from ${JSON.stringify(moduleUrl)};
    const timeout=createIdleTimeoutController(50);
    timeout.signal.addEventListener('abort',()=>console.log(timeout.getReason().code),{once:true});
  `;
  const code=execFileSync(process.execPath,['--input-type=module','-e',script],
    {encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(code.trim(),'ETIMEDOUT');
});

test('idle heartbeat timeout: stalled stream aborts promptly with ETIMEDOUT and proxy hint', async () => {
  const mockFetch = async (_url, {signal}) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        signal.addEventListener(
          'abort',
          () => {
            try {
              controller.error(signal.reason || new Error('aborted'));
            } catch {}
          },
          {once: true}
        );
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({'content-length': '1000'}),
      body: stream,
    };
  };

  const t0 = Date.now();
  const {response, idleTimeout} = await fetchOfficialPsd2LiveAsset(OFFICIAL_URL, {
    expectedTag: 'v3.15.0',
    expectedAssetName: 'PSD2Live-3.15.0-windows-x64-headless.zip',
    idleTimeoutMs: 110,
    fetchImpl: mockFetch,
  });

  const reader = response.body.getReader();
  let caught = null;
  try {
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(first.value.byteLength, 4);
    idleTimeout.touch();
    // Second read stalls forever until idle heartbeat fires
    await reader.read();
  } catch (err) {
    caught = idleTimeout.isTimedOut() ? idleTimeout.getReason() || err : err;
  } finally {
    idleTimeout.clear();
  }

  const elapsed = Date.now() - t0;
  assert.ok(caught, 'expected stalled stream to abort');
  assert.equal(idleTimeout.isTimedOut(), true);
  assert.equal(caught.code, 'ETIMEDOUT');
  assert.match(caught.message, /空闲超时/);
  assert.match(caught.message, /NODE_USE_ENV_PROXY=1/);
  assert.ok(elapsed < 1500, `expected prompt idle abort, took ${elapsed}ms`);
});

test('idle heartbeat timeout: redirect hops validate official host and clean up on rejection', async () => {
  const ctrl = createIdleTimeoutController(500);
  ctrl.clear();
  assert.equal(ctrl.isTimedOut(), false);

  let hops = 0;
  const mockFetch = async () => {
    hops += 1;
    return {
      ok: false,
      status: 302,
      headers: new Headers({location: 'https://evil.example.com/payload.zip'}),
      body: {cancel: async () => {}},
    };
  };

  await assert.rejects(
    () =>
      fetchOfficialPsd2LiveAsset(OFFICIAL_URL, {
        expectedTag: 'v3.15.0',
        expectedAssetName: 'PSD2Live-3.15.0-windows-x64-headless.zip',
        idleTimeoutMs: 200,
        fetchImpl: mockFetch,
      }),
    /非官方下载域名/
  );
  assert.equal(hops, 1);
});

test('disk failure during backpressure rejects the install and aborts the fetch', async () => {
  const {Writable} = await import('node:stream');
  const writer = new Writable({
    highWaterMark: 1,
    write(chunk, enc, callback) { callback(new Error('disk full')); },
  });
  const timer = createIdleTimeoutController(5000);
  await assert.rejects(streamPsd2LiveAsset(new Response('mock').body, writer, timer, () => {}), /disk full/);
  assert.equal(timer.signal.aborted, true);
  assert.equal(timer.isTimedOut(), false);
});
