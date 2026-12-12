'use strict';
/**
 * back-stack 历史条目同步回归测试（node:test + JSDOM）
 *
 * 被测行为：src/static/js/back-stack.js 的 push/pop/discard 必须保证
 * 「关闭弹层只消耗自己压入的那条历史条目」，绝不能退到上一个路由。
 *
 * 背景（真实 bug）：书架长按菜单（`_openShelfQuickMenu`）打开时会 pushState
 * 压入一条历史条目。Android 真机长按会同时触发 pointerdown 的 450ms 计时器
 * 与 contextmenu 事件，旧实现第二次打开会「先 discard()（history.back() 已
 * 排队）再 pushState」；back() 的目标条目在调用时就已确定，于是那条 back 落地
 * 时把位置退回了基础条目，而回退栈里还留着新弹层的条目 —— 两者错位。等用户
 * 关闭菜单时再 back() 一步，就退到了上一个路由：书架长按菜单关闭后误跳书城
 * （上一个页面恰好是 #/city）即此故。
 *
 * 断言口径：只要「当前历史条目已不属于该弹层」，discard()/pop() 就不得调用
 * history.back()；正常路径下则必须 step 一步。用 spy 计数 history.back()，
 * 避免依赖不同引擎对「排队中 back 的落点」的具体实现差异。
 *
 * 加载方式：JSDOM + vm.runInThisContext（与 tests/ui/test-carousel-selection-guard.js 同构）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const srcPath = join(__dirname, '..', '..', 'src', 'static', 'js', 'back-stack.js');
const SRC = readFileSync(srcPath, 'utf-8');

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 40));

/** 造一个「上一个路由是书城」的历史栈，并加载被测模块，返回 window */
async function createEnv() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/?zzg#/shelf',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  // 路由历史：#/shelf → #/city → #/shelf（让「上一条路由」是书城，放大误跳风险）
  win.location.hash = '#/city';
  await tick(30);
  win.location.hash = '#/shelf';
  await tick(30);

  // 被测模块通过全局 window/document/history 取环境
  global.window = win;
  global.document = win.document;
  global.history = win.history;
  global.CustomEvent = win.CustomEvent;
  global.MutationObserver = win.MutationObserver;
  vm.runInThisContext(SRC, { filename: srcPath, displayErrors: true });
  return win;
}

/** 统计 history.back() 调用次数（不改变真实历史行为） */
function spyBack(win) {
  const counter = { n: 0 };
  const real = win.history.back.bind(win.history);
  win.history.back = function () { counter.n++; return real(); };
  return counter;
}

describe('back-stack 历史条目同步（关闭弹层不得跳到上一个路由）', () => {

  test('push 写入令牌但不改变 URL / 路由', async () => {
    const win = await createEnv();
    const before = win.location.hash;
    win.BK.backStack.push(function () {});
    assert.equal(win.location.hash, before, 'push 不得改动 hash');
    assert.equal(win.history.state && win.history.state.bkBack, true, 'push 应写入 bkBack 标记');
    assert.equal(typeof win.history.state.bkBackId, 'number', 'push 应写入条目令牌 bkBackId');
  });

  test('正常打开→关闭：discard 消耗自己那条，回到基础条目且 hash 不变', async () => {
    const win = await createEnv();
    const backs = spyBack(win);
    win.BK.backStack.push(function () {});
    assert.equal(win.BK.backStack.size(), 1);

    win.BK.backStack.discard();
    assert.equal(win.BK.backStack.size(), 0, 'discard 后栈应为空');
    assert.equal(backs.n, 1, '正常关闭应恰好 back 一步');
    await tick(100);
    assert.equal(win.location.hash, '#/shelf', '关闭弹层必须留在书架');
    assert.equal(win.history.state && win.history.state.bkBack, undefined, '应已回到无标记的基础条目');
  });

  test('当前条目已不属于该弹层时，discard 不得 back（否则退到上一个路由 #/city）', async () => {
    const win = await createEnv();
    const backs = spyBack(win);
    win.BK.backStack.push(function () {});
    await tick(40);
    // 模拟「排队中的 back 已把位置退回基础条目」或 router.replaceState 复用了该条目：
    // 回退栈仍有残留回调，但当前历史条目已不再是本弹层压入的那一条。
    win.history.replaceState(null, '');

    win.BK.backStack.discard();
    assert.equal(win.BK.backStack.size(), 0, '残留回调应被丢弃');
    assert.equal(backs.n, 0, '当前条目不属于该弹层时不得 history.back()');
    await tick(100);
    assert.equal(win.location.hash, '#/shelf', '不得退到上一个路由');
  });

  test('back() 飞行期间打开的新弹层：关闭时仍恰好 back 一步，且不跨路由', async () => {
    const win = await createEnv();
    const backs = spyBack(win);
    // 第一轮打开菜单
    win.BK.backStack.push(function () {});
    // Android 长按双触发 / 重渲染后重开：discard()（back 排队）后立刻 push()
    win.BK.backStack.discard();
    win.BK.backStack.push(function () {});
    await tick(120); // 等排队的 back() 落地（popstate）

    // 用户关闭菜单
    win.BK.backStack.discard();
    // 两次关闭最多各 back 一步；多退就会跨过路由边界（下一条断言兜底）
    assert.ok(backs.n >= 1 && backs.n <= 2, '关闭菜单不得多退历史（实际 back ' + backs.n + ' 次）');
    assert.equal(win.BK.backStack.size(), 0, '回退栈应清空');
    await tick(120);
    assert.equal(win.location.hash, '#/shelf', '关闭菜单后必须仍在书架，不得退到 #/city');
  });

  test('系统返回键路径：popstate 执行栈顶回调后 hash 不变（菜单由回调关闭）', async () => {
    const win = await createEnv();
    let closed = 0;
    win.BK.backStack.push(function () { closed++; });
    win.history.back(); // 等价 Android 返回键 / 浏览器后退手势
    await tick(120);
    assert.equal(closed, 1, '返回键应触发一次关闭回调');
    assert.equal(win.BK.backStack.size(), 0, '回调执行后栈应空');
    assert.equal(win.location.hash, '#/shelf', '关闭菜单后必须留在书架');
  });
});
