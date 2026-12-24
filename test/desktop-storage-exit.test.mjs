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

test('confirmed quit awaits owned tasks, destroys hidden windows and resumes normal updater quit once', async () => {
  const source = fs.readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  const app = new EventEmitter(), events = [];
  const tasks = Promise.withResolvers();
  app.quit = () => events.push('quit');
  const ctx = {app, clearTimeout, clearInterval, clearImmediate, clearRelayoutTimers() {},
    setTimeout: (...args) => setTimeout(...args).unref(),
    tabFocusImmediate:null, tripoSuspendTimer:null, statusPollTimer:null, updateRecheckTimer:null,
    savedNoticeTimer:null, googleHintTimer:null, tripoDaemon:null,
    workbenchSrv:{agyMgr:{close:()=>tasks.promise}, server:{close:cb=>cb(), closeAllConnections:()=>events.push('disconnect')}},
    BaseWindow:{getAllWindows:()=>['main','popup'].map(name=>({isDestroyed:()=>false, destroy:()=>events.push(name)}))},
  };
  vm.runInNewContext(source.slice(source.indexOf('let cleanupStarted = false')), ctx);
  const quit = () => app.emit('before-quit', {preventDefault:()=>events.push('prevent')});
  quit(); quit();
  await new Promise(setImmediate);
  assert.deepEqual(events, ['prevent','disconnect','prevent']);
  tasks.resolve();
  await new Promise(setImmediate);
  quit();
  assert.deepEqual(events, ['prevent','disconnect','prevent','main','popup','quit']);
});
