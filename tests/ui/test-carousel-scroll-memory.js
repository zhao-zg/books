'use strict';
/**
 * carousel 切章滚动位置记忆测试（node:test + JSDOM）
 *
 * 被测行为：
 *   - 初始挂载时三页各自恢复到记住的位置（会话临时位置优先于持久化位置）
 *   - 恢复位置会钳制到页面最大可滚动高度
 *   - 滑走旧章节时保存旧章节位置；新章节恢复原位置而不是回到顶部
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

function createEnv() {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><body class="bk-reading-page">' +
    '<div id="bkReadingProgress"></div>' +
    '<div id="readingView" class="reading-view">' +
      '<div class="bk-carousel-track">' +
        '<div class="bk-carousel-page" id="carouselPagePrev"><div class="content" id="carouselContentPrev"><p>上一章</p></div></div>' +
        '<div class="bk-carousel-page" id="carouselPageCurr"><div class="content" id="chapterContent"><p id="para">当前章节</p></div></div>' +
        '<div class="bk-carousel-page" id="carouselPageNext"><div class="content" id="carouselContentNext"><p>下一章</p></div></div>' +
      '</div>' +
    '</div>' +
    '</body></html>',
    { url: 'http://localhost/#/bk1/2', pretendToBeVisual: true }
  );
  const win = dom.window;
  global.window = win;
  global.document = win.document;
  global.win = win;
  global.Node = win.Node;
  global.Element = win.Element;
  global.Text = win.Text;
  global.localStorage = win.localStorage;
  global.sessionStorage = win.sessionStorage;

  // 依赖的阅读视图函数（本测试只验证滚动记忆，其余以空实现替代）
  global.renderChapterContent = chapter => '<p>chapter ' + chapter.number + '</p>';
  global._applyMdEnhancements = () => {};
  global.initPdfPageLazyRender = () => {};
  global._checkChapterScrollCompletion = () => {};
  global.saveReadingProgress = () => {};
  global._retryCheckScrollCompletion = () => {};
  global._updateTopReadingProgress = () => {};
  global.BKRenderer = { _currentBookTitle: '测试书', _currentChapterTitle: '' };
  win.BKRouter = { navigate: () => {} };

  const dir = join(__dirname, '..', '..', 'src', 'static', 'js', 'renderer');
  for (const file of ['renderer-data.js', 'renderer-carousel.js']) {
    const srcPath = join(dir, file);
    vm.runInThisContext(readFileSync(srcPath, 'utf-8'), { filename: srcPath, displayErrors: true });
  }
  return { dom, win };
}

function sizedPage(el) {
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 }
  });
  return el;
}

function dispatchTouch(win, el, type, x, y) {
  const ev = new win.Event(type, { bubbles: true, cancelable: true });
  ev.touches = [{ clientX: x, clientY: y, identifier: 0 }];
  ev.changedTouches = ev.touches;
  el.dispatchEvent(ev);
}

test('三页初始恢复记忆位置，且会话临时位置优先并钳制越界值', () => {
  const { dom, win } = createEnv();
  const pages = win.document.querySelectorAll('.bk-carousel-page');
  pages.forEach(sizedPage);

  // 上一章只有持久化位置；当前章会话临时位置优先于持久化位置；下一章越界应钳制到 800
  win.localStorage.setItem('bk_scroll:bk1/1', '150');
  win.localStorage.setItem('bk_scroll:bk1/2', '100');
  win.sessionStorage.setItem('bk_tmp_scroll:bk1/2', '300');
  win.localStorage.setItem('bk_scroll:bk1/3', '1200');

  _installCarouselSwipe('bk1', [{ number: 1 }, { number: 2 }, { number: 3 }], 2);

  assert.equal(pages[0].scrollTop, 150);
  assert.equal(pages[1].scrollTop, 300);
  assert.equal(pages[2].scrollTop, 800, '越界位置必须钳制到 scrollHeight - clientHeight');
  _removeSwipeHandler();
  dom.window.close();
});

test('滑到下一章时保存旧章位置并恢复新章位置，不回到顶部', () => {
  const { dom, win } = createEnv();
  const pages = win.document.querySelectorAll('.bk-carousel-page');
  pages.forEach(sizedPage);

  win.localStorage.setItem('bk_scroll:bk1/2', '300');
  win.localStorage.setItem('bk_scroll:bk1/3', '500');
  startScrollTracking('bk1/2');
  _installCarouselSwipe('bk1', [{ number: 1 }, { number: 2 }, { number: 3 }], 2);

  // 确认初始恢复后，从当前页向左滑到下一章
  assert.equal(pages[1].scrollTop, 300);
  const para = win.document.getElementById('para');
  const track = win.document.querySelector('.bk-carousel-track');
  dispatchTouch(win, para, 'touchstart', 300, 300);
  dispatchTouch(win, para, 'touchmove', 150, 300);
  dispatchTouch(win, para, 'touchend', 150, 300);

  const transitionEnd = new win.Event('transitionend', { bubbles: true });
  Object.defineProperty(transitionEnd, 'propertyName', { value: 'transform' });
  track.dispatchEvent(transitionEnd);

  // 旧章节 2 的位置保存到会话临时 + 持久化
  assert.equal(win.sessionStorage.getItem('bk_tmp_scroll:bk1/2'), '300');
  assert.equal(win.localStorage.getItem('bk_scroll:bk1/2'), '300');
  // 新当前页是章节 3，恢复到记住的 500 而不是 0
  const curr = win.document.getElementById('carouselPageCurr');
  assert.equal(curr.scrollTop, 500);
  assert.equal(_carouselChapterNum, 3);
  _removeSwipeHandler();
  dom.window.close();
});
