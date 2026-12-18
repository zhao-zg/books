'use strict';
/**
 * 书城 → 阅读 → 返回书城 回归测试（node:test + JSDOM）
 *
 * 被测行为：从书城打开书籍后，返回时不得重置到书城 L1 系列网格，
 * 必须原位恢复离开前的书城下钻视图、模块状态和滚动位置。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const { JSDOM } = require('jsdom');

function load(win, path) {
  const script = win.document.createElement('script');
  script.textContent = readFileSync(join(__dirname, '..', '..', 'src', 'static', 'js', ...path), 'utf8');
  win.document.body.appendChild(script);
}

function createEnv() {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><div id="homeView"><div class="bk-city-page" id="cityRoot">city</div></div><div id="app"></div></body></html>',
    { url: 'http://localhost/#/city', pretendToBeVisual: true, runScripts: 'dangerously' }
  );
  const win = dom.window;
  win.requestAnimationFrame = fn => { fn(); return 1; };
  win.scrollTo = (x, y) => { win.__lastScrollTo = [x, y]; };
  Object.defineProperty(win, 'scrollY', { configurable: true, value: 480 });
  load(win, ['renderer', 'renderer-shared.js']);
  load(win, ['renderer', 'renderer-utils.js']);
  load(win, ['renderer', 'renderer-data.js']);
  load(win, ['renderer', 'renderer-city.js']);
  return dom;
}

test('书城打开书籍后返回：原位恢复视图、下钻滚动 key 和滚动位置', () => {
  const dom = createEnv();
  const win = dom.window;
  win._cityCurrentScrollKey = 'city-book';
  const root = win.document.getElementById('cityRoot');

  win._cityOnRouteChange('city', 'book-1/2');
  assert.equal(win._cityHasReturnView(), true);
  win._cityOnRouteChange('book-1/2', 'city');

  const restored = win._cityRestoreViewIfPending(win.document.getElementById('homeView'));
  assert.equal(restored, true);
  assert.equal(win.document.getElementById('cityRoot'), root, '必须复用原书城 DOM，不得重置为 L1');
  assert.equal(win.localStorage.getItem('bk_scroll:city-book'), '480');
  assert.deepEqual(win.__lastScrollTo, [0, 480]);
  assert.equal(win._cityHasReturnView(), false);
  dom.window.close();
});

test('阅读流程内部切换保持书城来源；切到书架等其它路由则清除', () => {
  const dom = createEnv();
  const win = dom.window;

  win._cityOnRouteChange('city', 'book-1');
  win._cityOnRouteChange('book-1', 'book-1/2');
  win._cityOnRouteChange('book-1/2', 'book-2/1');
  assert.equal(win._cityHasReturnView(), true, '同一阅读流程内换书/换章不应丢失书城来源');

  win._cityOnRouteChange('book-2/1', 'shelf');
  assert.equal(win._cityHasReturnView(), false);
  win._cityOnRouteChange('shelf', 'book-3/1');
  assert.equal(win._cityHasReturnView(), false, '从书架打开的书不应返回书城');
  assert.equal(win._cityRestoreViewIfPending(win.document.getElementById('homeView')), false);
  dom.window.close();
});

test('非书城来源进入阅读：返回书城时不恢复也不重置', () => {
  const dom = createEnv();
  const win = dom.window;
  win._cityOnRouteChange('shelf', 'book-1/1');
  assert.equal(win._cityHasReturnView(), false);
  win._cityOnRouteChange('book-1/1', 'city');
  assert.equal(win._cityRestoreViewIfPending(win.document.getElementById('homeView')), false);
  dom.window.close();
});
