import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import {checkProjectDirectory, projectSessionFile} from '../desktop/project-storage.mjs';

test('library selection keeps legacy state, separates custom sessions and refuses managed folders', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-library-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const original = path.join(root, 'Projects');
  const managed = path.join(root, 'resources');
  const custom = path.join(root, '工程 2');
  fs.mkdirSync(custom);
  fs.mkdirSync(path.join(managed, 'nested'), {recursive:true});
  assert.equal(checkProjectDirectory(custom, [managed]), fs.realpathSync.native(custom));
  assert.deepEqual(fs.readdirSync(custom), []);
  assert.throws(() => checkProjectDirectory(path.join(managed, 'nested'), [managed]), /Reserved/);
  assert.throws(() => checkProjectDirectory(original, [managed]), /ENOENT/);
  assert.equal(fs.existsSync(original), false);
  const legacy = projectSessionFile(root, original, original);
  assert.equal(legacy, path.join(root, 'session.json'));
  const alternate = projectSessionFile(root, custom, original);
  assert.notEqual(alternate, legacy);
  assert.equal(projectSessionFile(root, custom + path.sep, original), alternate);
  assert.notEqual(projectSessionFile(root, custom + '2', original), alternate);
});

test('confirmed quit hides immediately, closes views before windows and resumes updater quit once', async () => {
  const source = fs.readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  const app = new EventEmitter(), events = [];
  const tasks = Promise.withResolvers(), pi = Promise.withResolvers();
  app.quit = () => events.push('quit');
  const view = name => ({webContents:{isDestroyed:()=>false, close:options=>{
    assert.equal(options.waitForBeforeUnload, false);
    events.push(name);
  }}});
  const delays = [];
  const ctx = {app, clearTimeout, clearInterval, clearImmediate, clearRelayoutTimers() {},
    setTimeout: (_, ms) => ({unref: () => delays.push(ms)}),
    workbenchView:view('workbench'), toolbarView:view('toolbar'), tripoView:view('tripo'),
    tabFocusImmediate:null, tripoSuspendTimer:null, statusPollTimer:null, updateRecheckTimer:null,
    savedNoticeTimer:null, googleHintTimer:null, tripoDaemon:null,
    piHost:{close:()=>{events.push('pi');return pi.promise;}},
    workbenchSrv:{agyMgr:{close:()=>tasks.promise}, server:{close:cb=>cb(), closeAllConnections:()=>events.push('disconnect')}},
    BaseWindow:{getAllWindows:()=>['main','popup'].map(name=>({isDestroyed:()=>false,
      hide:name === 'main' ? ()=>events.push('hide') : undefined, destroy:()=>events.push(name)}))},
  };
  vm.runInNewContext(source.slice(source.indexOf('let cleanupStarted = false')), ctx);
  const quit = () => app.emit('before-quit', {preventDefault:()=>events.push('prevent')});
  quit(); quit();
  await new Promise(setImmediate);
  assert.deepEqual(delays, [3500]);
  assert.deepEqual(events, ['prevent','hide','pi','disconnect','prevent']);
  tasks.resolve();
  await new Promise(setImmediate);
  assert.ok(!events.includes('quit'), 'quit must wait for piHost shutdown');
  pi.resolve();
  await new Promise(setImmediate);
  quit();
  assert.deepEqual(events, ['prevent','hide','pi','disconnect','prevent','workbench','toolbar','tripo','main','popup','quit']);
});

test('Tripo shutdown drops idle and active connections even when disconnect stalls', async () => {
  const source = fs.readFileSync(new URL('../tripo_mcp/daemon.mjs', import.meta.url), 'utf8');
  const close = source.slice(source.indexOf('async function close()'), source.indexOf('const dispatch ='));
  const events = [];
  let expire;
  const pending = vm.runInNewContext(`${close}\nclose()`, {
    idleTimer:null, allStateFiles:[], clearTimeout,
    setTimeout(fn, ms) { assert.equal(ms, 500); expire = fn; },
    controller:{disconnect:()=>new Promise(()=>{})},
    srv:{
      close(cb) { events.push('close'); cb(); },
      closeIdleConnections:()=>events.push('idle'),
      closeAllConnections:()=>events.push('all'),
    },
    onSelfStop:()=>events.push('stop'),
  });
  await new Promise(setImmediate);
  assert.deepEqual(events, ['close','idle','all']);
  expire();
  await pending;
  assert.equal(events.at(-1), 'stop');
});
