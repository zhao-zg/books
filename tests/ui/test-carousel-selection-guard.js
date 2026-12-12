'use strict';
/**
 * renderer-carousel 文字选择让位守卫测试（node:test + JSDOM）
 *
 * 被测行为：src/static/js/renderer/renderer-carousel.js 横滑翻页手势在
 * 「长按选中正文文字后拖动（划线扩选）」场景下必须让位：
 *   - 不激活横滑（不加 bk-swipe-active、不位移 track、不 preventDefault）
 *   - touchend 后不触发切章导航（hash 不变）
 * 同时回归验证：
 *   - 无选区的快速横滑照常激活
 *   - 残留旧选区 + 快速横滑仍可激活（旧选区不永久封锁翻页）
 *   - 正文之外的选区（外部控件）不触发让位
 *
 * 加载方式：JSDOM + vm.runInThisContext（与 tests/lazy-renderer.test.js 同构），
 * 手工构造三页轮播 DOM，用 Event + touches 扩展属性模拟触摸序列
 * （JSDOM 未实现 TouchEvent，用基础 Event 挂 touches 自定义属性代替）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// ── 构造 JSDOM 环境并加载被测模块 ──────────────────────────────────────
const dom = new JSDOM(
  '<!DOCTYPE html><html><body>' +
  '<div id="outside">正文之外的文本</div>' +
  '<div id="readingView" class="reading-view">' +
    '<div class="bk-carousel-track">' +
      '<div class="bk-carousel-page"><div class="content" id="carouselContentPrev"><p>上一章</p></div></div>' +
      '<div class="bk-carousel-page"><div class="content" id="chapterContent"><p id="para">当前章节正文，提供足够长的可选中文字。</p></div></div>' +
      '<div class="bk-carousel-page"><div class="content" id="carouselContentNext"><p>下一章</p></div></div>' +
    '</div>' +
  '</div>' +
  '</body></html>',
  { url: 'http://localhost/', pretendToBeVisual: true }
);
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;
global.Node = dom.window.Node;
global.Element = dom.window.Element;
global.Text = dom.window.Text;

const srcPath = join(__dirname, '..', '..', 'src', 'static', 'js', 'renderer', 'renderer-carousel.js');
vm.runInThisContext(readFileSync(srcPath, 'utf-8'), { filename: srcPath, displayErrors: true });

// ── 测试素材 ────────────────────────────────────────────────────────────
const chapters = [{ number: 1 }, { number: 2 }, { number: 3 }];
const para = document.getElementById('para');
const outside = document.getElementById('outside');
const track = document.querySelector('.bk-carousel-track');
const REST_TRANSFORM = 'translateX(-1024px)'; // JSDOM 无布局：offsetWidth=0 → 回退 win.innerWidth=1024

function setup() {
  _removeSwipeHandler();
  win.getSelection().removeAllRanges();
  _installCarouselSwipe('bk1', chapters, 2);
}

function teardown() {
  _removeSwipeHandler();
  win.getSelection().removeAllRanges();
}

// 模拟触摸事件（JSDOM 无 TouchEvent，用基础 Event 挂 touches 属性）
function dispatchTouch(el, type, x, y) {
  const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
  ev.touches = [{ clientX: x, clientY: y, identifier: 0 }];
  ev.changedTouches = ev.touches;
  el.dispatchEvent(ev);
  return ev;
}

// 选中元素全部内容
function selectAllOf(el) {
  const sel = win.getSelection();
  sel.removeAllRanges();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.addRange(range);
  return sel;
}

// 快速横滑：touchstart 后立即 touchmove（elapsed ≈ 0ms）
function fastDragTo(x2) {
  dispatchTouch(para, 'touchstart', 100, 300);
  return dispatchTouch(para, 'touchmove', x2, 300);
}

// 慢拖（长按后拖动）：touchstart 后把 Date.now 前拨 500ms 再 touchmove
function slowDragTo(x2) {
  dispatchTouch(para, 'touchstart', 100, 300);
  const realNow = Date.now;
  const base = realNow();
  Date.now = function () { return base + 500; };
  try {
    return dispatchTouch(para, 'touchmove', x2, 300);
  } finally {
    Date.now = realNow;
  }
}

// ── 用例 ────────────────────────────────────────────────────────────────
describe('carousel 文字选择让位守卫', () => {

  test('长按选中正文后拖动：横滑必须让位，不得激活/位移/切章', () => {
    setup();
    try {
      selectAllOf(para);
      const moveEv = slowDragTo(160); // dx=60，横向主导
      assert.equal(moveEv.defaultPrevented, false, '不得 preventDefault（会切断原生选区拖动）');
      assert.equal(track.classList.contains('bk-swipe-active'), false, '不得进入横滑激活态');
      assert.equal(track.style.transform, REST_TRANSFORM, 'track 不得跟手位移');
      dispatchTouch(para, 'touchend', 160, 300);
      assert.equal(win.location.hash, '', '不得触发切章导航');
    } finally {
      teardown();
    }
  });

  test('无选区快速横滑：照常激活（翻页不受影响）', () => {
    setup();
    try {
      fastDragTo(160);
      assert.equal(track.classList.contains('bk-swipe-active'), true, '横滑应照常激活');
      assert.equal(track.style.transform, 'translateX(60px)', 'track 应跟手位移（dx=60, pageW=0）');
    } finally {
      teardown();
    }
  });

  test('残留旧选区 + 快速横滑：仍可激活（旧选区不永久封锁翻页）', () => {
    setup();
    try {
      selectAllOf(para);
      fastDragTo(160);
      assert.equal(track.classList.contains('bk-swipe-active'), true, '快速横滑应照常激活');
    } finally {
      teardown();
    }
  });

  test('选区位于正文之外：慢拖不触发让位，横滑照常激活', () => {
    setup();
    try {
      selectAllOf(outside); // #outside 无 .content/.bible-reading 祖先
      slowDragTo(160);
      assert.equal(track.classList.contains('bk-swipe-active'), true, '正文外选区不应阻断横滑');
    } finally {
      teardown();
    }
  });

});
