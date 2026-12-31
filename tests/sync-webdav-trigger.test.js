'use strict';
/**
 * sync-webdav-trigger 同步状态事件单元测试（node:test + JSDOM）
 *
 * 被测目标：src/static/js/sync/sync-webdav-trigger.js 新增的状态事件机制
 *   - onSyncStateChange(cb)   订阅同步状态变化（返回取消订阅函数）
 *   - getSyncState()          读当前状态快照
 *   - runSync()               开始/结束/失败时向订阅者广播状态
 *
 * 状态对象形状（供任务 6 中心页订阅）：
 *   { running: boolean, lastSyncTs: number|null, lastResult: object|null,
 *     lastError: string|null }
 *
 * 测试策略：mock BK.SyncWebDAV.sync / WebDavManager.getSyncConfig，
 * 不碰真网络；只验证状态转换与订阅广播的纯逻辑。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// ── 构造 JSDOM 环境并加载被测模块 ──────────────────────────────────────
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
});
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;

// mock：document.readyState='complete' 避免模块加载时绑 DOMContentLoaded init
// （init 内部 addEventListener 与 console.log 无害，且 __syncWebDavTriggerInit 守卫幂等）

// 先清空依赖，模块加载后才注入 mock
win.BK = win.BK || {};
win.BK.SyncWebDAV = null;
win.WebDavManager = null;

const srcPath = join(__dirname, '..', 'src', 'static', 'js', 'sync', 'sync-webdav-trigger.js');
const srcCode = readFileSync(srcPath, 'utf-8');
vm.runInThisContext(srcCode, { filename: srcPath, displayErrors: true });

const TRIGGER = win.BK.SyncWebDAVTrigger;
assert.ok(TRIGGER, 'sync-webdav-trigger.js 必须暴露 win.BK.SyncWebDAVTrigger');

// ── 辅助：等待微任务队列排空（flush 所有 promise chain）──────────────────
function flushMicrotasks() {
  return new Promise(function (resolve) { setTimeout(resolve, 0); });
}

// ── mock 注入 ────────────────────────────────────────────────────────────
function installMocks(syncImpl) {
  win.BK.SyncWebDAV = {
    sync: syncImpl || function () { return Promise.resolve({ pulled: 0, pushed: 0, errors: [] }); }
  };
  win.WebDavManager = {
    getSyncConfig: function () { return { id: 'wd_test', url: 'https://dav.example.com' }; }
  };
}

// ── 测试 ────────────────────────────────────────────────────────────────

describe('onSyncStateChange 订阅机制', () => {
  test('初始状态：未运行、无历史', () => {
    var st = TRIGGER.getSyncState();
    assert.equal(typeof st.running, 'boolean');
    assert.equal(st.running, false);
    assert.equal(st.lastSyncTs, null);
    assert.equal(st.lastError, null);
  });

  test('订阅返回取消函数；取消后不再收到广播', async () => {
    installMocks();
    var received = [];
    var off = TRIGGER.onSyncStateChange(function (st) { received.push(st); });
    assert.equal(typeof off, 'function');

    await TRIGGER.runSync();
    var before = received.length;
    assert.ok(before >= 2, '至少收到 running=true 与 running=false 两次广播');

    off();
    await TRIGGER.runSync();
    assert.equal(received.length, before, '取消订阅后不再广播');
  });

  test('runSync 成功：广播 running true → false，lastSyncTs 更新，lastResult 携带结果', async () => {
    installMocks(function () {
      return Promise.resolve({ pulled: 2, pushed: 1, errors: [] });
    });
    var states = [];
    TRIGGER.onSyncStateChange(function (st) { states.push(Object.assign({}, st)); });

    await TRIGGER.runSync();

    assert.equal(states.length, 2);
    assert.equal(states[0].running, true);
    assert.equal(states[1].running, false);
    assert.ok(states[1].lastSyncTs, 'lastSyncTs 已记录');
    assert.deepEqual(states[1].lastResult, { pulled: 2, pushed: 1, errors: [] });
    assert.equal(states[1].lastError, null);

    var snap = TRIGGER.getSyncState();
    assert.equal(snap.running, false);
    assert.deepEqual(snap.lastResult, { pulled: 2, pushed: 1, errors: [] });
  });

  test('runSync 失败：广播 running true → false，lastError 记录信息', async () => {
    installMocks(function () {
      return Promise.reject(new Error('网络不可达'));
    });
    var states = [];
    TRIGGER.onSyncStateChange(function (st) { states.push(Object.assign({}, st)); });

    await TRIGGER.runSync();

    assert.equal(states.length, 2);
    assert.equal(states[1].running, false);
    assert.equal(states[1].lastError, '网络不可达');
    // 失败时 lastResult 置空
    assert.equal(states[1].lastResult, null);
    assert.equal(TRIGGER.getSyncState().lastError, '网络不可达');
  });

  test('runSync 完成但含错误条目：lastError 汇总错误信息（视作失败广播）', async () => {
    installMocks(function () {
      return Promise.resolve({ pulled: 0, pushed: 0, errors: [{ id: 'b1', error: 'boom' }] });
    });
    await TRIGGER.runSync();
    var st = TRIGGER.getSyncState();
    assert.equal(st.lastError !== null && st.lastError.indexOf('boom') >= 0, true);
  });

  test('WebDAV 未配置：不进入同步、不广播 running 状态', async () => {
    win.WebDavManager = {
      getSyncConfig: function () { return null; }
    };
    var received = [];
    TRIGGER.onSyncStateChange(function (st) { received.push(st); });
    await TRIGGER.runSync();
    assert.equal(received.length, 0, '未配置时不广播');
    assert.equal(TRIGGER.getSyncState().running, false);
  });

  test('并发守卫：同步进行中再次 runSync 等待首个请求完成', async () => {
    var resolveFirst;
    installMocks(function () {
      return new Promise(function (r) { resolveFirst = r; });
    });
    var states = [];
    TRIGGER.onSyncStateChange(function (st) { states.push(st); });

    var p1 = TRIGGER.runSync();
    await flushMicrotasks();
    assert.equal(TRIGGER.getSyncState().running, true);

    var p2 = TRIGGER.runSync();
    await flushMicrotasks();
    assert.equal(TRIGGER.getSyncState().running, true, '第二次调用不影响进行中的同步');

    resolveFirst({ pulled: 0, pushed: 0, errors: [] });
    await p1;
    await p2;
    assert.equal(TRIGGER.getSyncState().running, false);
  });
});

// 独立触发器 + 可控的退书定时器，避免真实等待两秒。
function instance(t, manager, sync) {
  const { window: w } = new JSDOM('', { url: 'https://localhost/' });
  t.after(() => w.close());
  w.WebDavManager = manager;
  w.BK = { SyncWebDAV: { sync } };
  let timer;
  vm.runInNewContext(srcCode, {
    window: w, document: w.document, console,
    setTimeout(cb) { timer = cb; return 1; }, clearTimeout() { timer = null; }
  });
  const trigger = w.BK.SyncWebDAVTrigger;
  trigger.init();
  return {
    w, trigger,
    exit() {
      trigger._onPageChange({ detail: { path: 'a/1' } });
      trigger._onPageChange({ detail: { path: 'shelf' } });
      assert.ok(timer);
      timer();
    }
  };
}

test('等配置就绪再读私人目标，未选择或为公共书库时禁止发送', async t => {
  let ready = false;
  const sent = [];
  const manager = {
    async ensureCryptoReady() { ready = true; },
    getActiveConfig: () => ({ id: 'public', preset: true }),
    getSyncConfig() { if (!ready) throw new Error('未就绪'); return { id: 'selected' }; }
  };
  const { trigger } = instance(t, manager, async cfg => { sent.push(cfg.id); });
  await trigger.runSync();
  manager.getSyncConfig = () => null;
  await trigger.runSync();
  delete manager.getSyncConfig;
  await trigger.runSync();
  manager.getActiveConfig = () => ({ id: 'unselected' });
  await trigger.runSync();
  assert.deepEqual(sent, ['selected']);
});

test('同步调用同步抛错也会释放守卫，恢复联网时重试一次', async t => {
  let calls = 0;
  const { w, trigger } = instance(t, { getSyncConfig: () => ({ id: 'a' }) }, () => {
    if (!calls++) throw new Error('离线');
    return Promise.resolve({ pulled: 0, pushed: 1, errors: [] });
  });
  await trigger.runSync();
  assert.equal(trigger.getSyncState().lastError, '离线');
  assert.equal(trigger.getSyncState().running, false);
  w.dispatchEvent(new w.Event('online'));
  await flushMicrotasks();
  assert.equal(calls, 2);
  assert.equal(trigger.getSyncState().lastResult.pushed, 1);
  w.dispatchEvent(new w.Event('online'));
  await flushMicrotasks();
  assert.equal(calls, 2);
});

test('运行中重复手动同步共用 Promise，多次退书则合并成一次后续同步', async t => {
  let release;
  let calls = 0;
  const { trigger, exit } = instance(t, { getSyncConfig: () => ({ id: 'a' }) }, async () => {
    if (!calls++) await new Promise(resolve => { release = resolve; });
    return { pulled: 0, pushed: 1, errors: [] };
  });
  const first = trigger.runSync();
  await flushMicrotasks();
  assert.equal(trigger.runSync(), first);
  exit();
  exit();
  assert.equal(calls, 1);
  release();
  await first;
  await flushMicrotasks();
  assert.equal(calls, 2);
  assert.equal(trigger.getSyncState().running, false);
});

test('退书同步排队后重新进入阅读，取消未执行的队列直到下次退书', async t => {
  let release;
  let calls = 0;
  const { trigger, exit } = instance(t, { getSyncConfig: () => ({ id: 'a' }) }, async () => {
    if (!calls++) await new Promise(resolve => { release = resolve; });
    return { pulled: 0, pushed: 0, errors: [] };
  });
  const first = trigger.runSync();
  await flushMicrotasks();
  exit();
  trigger._onPageChange({ detail: { path: 'b/1' } });
  release();
  await first;
  assert.equal(calls, 1);
  exit();
  await flushMicrotasks();
  assert.equal(calls, 2);
});

test('切换私人目标后不沿用前一个目标的结果或重试', async t => {
  let id = 'a';
  const sent = [];
  const { w, trigger } = instance(t, { getSyncConfig: () => ({ id }) }, async cfg => {
    sent.push(cfg.id);
    throw new Error('网络错误');
  });
  await trigger.runSync();
  assert.equal(trigger.getSyncState().lastError, '网络错误');
  id = 'b';
  assert.equal(trigger.getSyncState().lastError, null);
  assert.equal(trigger.getSyncState().lastSyncTs, null);
  w.dispatchEvent(new w.Event('online'));
  await flushMicrotasks();
  assert.deepEqual(sent, ['a']);
});

test('WebView 退书后立即隐藏先执行退书同步；阅读中和无失败的前台恢复不自动同步', async t => {
  let calls = 0;
  const { w, trigger } = instance(t, { getSyncConfig: () => ({ id: 'a' }) }, async () => {
    if (!calls++) throw new Error('离线');
    return { pulled: 0, pushed: 1, errors: [] };
  });
  const visibility = async hidden => {
    Object.defineProperty(w.document, 'hidden', { configurable: true, value: hidden });
    w.document.dispatchEvent(new w.Event('visibilitychange'));
    await flushMicrotasks();
  };
  const page = path => trigger._onPageChange({ detail: { path } });
  await visibility(false);
  assert.equal(calls, 0);
  page('a/2');
  w.BKRouter = { currentPath: () => 'a/2' };
  page('');
  await visibility(true);
  assert.equal(calls, 1);
  page('a/3');
  await visibility(false);
  assert.equal(calls, 1);
  page('series/a');
  await visibility(true);
  await visibility(false);
  assert.equal(calls, 2);
});
