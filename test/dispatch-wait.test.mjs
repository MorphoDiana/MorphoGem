import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {runDispatchCliCommand} from '../scripts/agy-dispatch-cli.mjs';

async function fixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('dispatch and closed-loop tolerate 306 seconds without headers, without fetch or replay', async t => {
  let started;
  const requests = [];
  const origin = await fixture(t, (req, res) => {
    requests.push(req.url);
    req.resume();
    req.on('end', () => {
      setTimeout(() => res.end(JSON.stringify({ok:true, summary:'已完成'})), 306000);
      started.resolve();
    });
  });
  t.mock.method(globalThis, 'fetch', () => { throw Error('long POST must not use fetch'); });
  t.mock.timers.enable({apis:['setTimeout']});
  for (const cmd of ['dispatch', 'closed-loop']) {
    started = Promise.withResolvers();
    const pending = runDispatchCliCommand({cmd, stage:'views', task:'六视图', origin});
    await started.promise;
    t.mock.timers.tick(306000);
    assert.equal((await pending).summary, '已完成');
  }
  assert.deepEqual(requests, ['/api/agy/dispatch','/api/agy/run-closed-loop']);
});

test('worker error and connection loss are distinct; neither triggers a second POST', async t => {
  let calls = 0;
  const origin = await fixture(t, (req,res) => {
    if (++calls === 1) res.writeHead(409).end(JSON.stringify({error:'busy'}));
    else req.socket.destroy();
  });
  const send = () => runDispatchCliCommand({cmd:'dispatch',stage:'views',origin});
  await assert.rejects(send(), {message:'busy', statusCode:409});
  await assert.rejects(send(), /status.*勿重复派发/);
  assert.equal(calls,2);
});
