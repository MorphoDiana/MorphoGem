import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import vm from 'node:vm';

const source = readFileSync(new URL('../desktop/main.mjs',import.meta.url),'utf8');
const handlers = source.slice(source.indexOf('function installClosePrompt'),source.indexOf('app.whenReady().then'));
function desktop() {
  const notices = [], calls = [];
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFocused: () => true, isMinimized: () => false,
    minimize() { this.isMinimized = () => true; calls.push('minimize'); },
    restore() { this.isMinimized = () => false; calls.push('restore'); },
    focus: () => calls.push('focus'), flashFrame: () => calls.push('flash'),
  });
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor({body}) { super(); this.body = body; }
    show() { notices.push(this); }
  }
  const ctx = {win, calls, notices, Notification, uiState:{activeTab:'workbench'},
    setActiveTab: tab => calls.push(tab), cleanupStarted:false, isSmokeTest:false,
    app: {getLocale: () => 'zh-CN', quit: () => { ctx.cleanupStarted=true; calls.push('quit'); }},
    dialog:{showMessageBox: async () => {calls.push('prompt'); return {response:ctx.answer};}},
  };
  vm.runInNewContext(handlers+'\ninstallClosePrompt(win);',ctx);
  ctx.close = () => win.listeners('close')[0]({preventDefault:()=>calls.push('prevent')});
  return ctx;
}

test('close prompt is single-flight, cancel is harmless, quit bypasses the next close',async () => {
  const d=desktop();
  d.answer=2;
  await Promise.all([d.close(),d.close()]);
  assert.deepEqual(d.calls,['prevent','prompt','prevent']);
  d.answer=0;
  await d.close();
  assert.equal(d.win.isMinimized(),true);
  d.answer=1;
  await d.close();
  await d.close();
  assert.deepEqual(d.calls.slice(3),['prevent','prompt','minimize','prevent','prompt','quit']);
});

test('background notifications distinguish task outcomes and restore the workbench on click',() => {
  const d=desktop();
  d.notifyTaskFinished('completed');
  d.win.minimize();
  for (const status of ['error','aborted','running']) d.notifyTaskFinished(status);
  assert.equal(d.notices.length,0);
  for (const [status,label] of Object.entries({single_turn:'已回复',waiting_user:'确认',max_rounds:'尚未完成',stalled:'暂停',completed:'任务已完成'})) {
    d.notifyTaskFinished(status);
    assert.ok(d.notices.at(-1).body.includes(label));
  }
  assert.equal(d.notices.length,5);
  d.notices.at(-1).emit('click');
  assert.deepEqual(d.calls,['minimize','restore','workbench','focus']);
  d.win.isFocused=()=>false;
  d.Notification.isSupported=()=>false;
  d.notifyTaskFinished('completed');
  assert.equal(d.calls.at(-1),'flash');
  d.cleanupStarted=true;
  d.notices[0].emit('click');
  assert.equal(d.calls.at(-1),'flash');
});
