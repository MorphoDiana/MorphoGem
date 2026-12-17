import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {watchImageOutput} from '../scripts/image-watch.mjs';

function fixture(t, initial = {}) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout']});
  const dir = mkdtempSync(join(tmpdir(), 'image-watch-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const write = (name, data) => writeFileSync(join(dir, name), data);
  for (const [name, data] of Object.entries(initial)) write(name, data);
  const events = [];
  const stop = watchImageOutput({
    dir, timeoutMs: 50, intervalMs: 10,
    onProgress: name => events.push(name),
    onTimeout: () => events.push('timeout'),
  });
  t.after(stop);
  return {dir, write, events, stop, tick: ms => t.mock.timers.tick(ms)};
}

test('no output triggers exactly one timeout', t => {
  const {tick, events} = fixture(t);
  tick(49);
  assert.deepEqual(events, []);
  tick(1);
  assert.deepEqual(events, ['timeout']);
  tick(100);
  assert.deepEqual(events, ['timeout']);
});

test('new images and size changes restart the full idle period', t => {
  const {write, tick, events} = fixture(t);
  for (const name of ['a.PNG', 'b.jpg', 'c.jpeg', 'd.webp']) {
    write(name, 'a');
    tick(40);
  }
  write('a.PNG', 'ab');
  tick(40);
  tick(49);
  assert.deepEqual(events, ['a.PNG', 'b.jpg', 'c.jpeg', 'd.webp', 'a.PNG']);
  tick(1);
  assert.equal(events.at(-1), 'timeout');
});

test('logs, empty images, directories and same-size rewrites do not extend the deadline', t => {
  const {dir, write, tick, events} = fixture(t, {'existing.png': 'abc'});
  mkdirSync(join(dir, 'folder.jpg'));
  write('empty.png', '');
  write('existing.png', 'xyz');
  for (let i = 1; i <= 5; i++) {
    write('run.png.log', 'x'.repeat(i));
    tick(10);
  }
  assert.deepEqual(events, ['timeout']);
});

test('stop suppresses both progress and timeout', t => {
  const {stop, write, tick, events} = fixture(t);
  write('pending.png', 'abc');
  stop();
  tick(100);
  assert.deepEqual(events, []);
});
