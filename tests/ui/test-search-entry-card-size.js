'use strict';
/**
 * 全局搜索结果：系列/分类入口卡尺寸回归测试（node:test + JSDOM）
 *
 * 期望：系列/分类入口与普通书籍结果使用同样的小号（md）封面与紧凑行布局，
 * 不再使用书城海报卡（bk-poster-card / bk-poster-grid）的大卡片。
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

test('全局搜索的系列/分类入口使用与普通书籍一致的小封面', () => {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><div id="results"></div></body></html>',
    { url: 'http://localhost/', runScripts: 'dangerously' }
  );
  const win = dom.window;
  load(win, ['renderer', 'renderer-shared.js']);
  load(win, ['renderer', 'renderer-utils.js']);
  win.BKRenderer = { _coverHTML: win._coverHTML, _getSeriesColor: win._getSeriesColor };
  load(win, ['search.js']);

  const search = win.BKSearch;
  search._resultsEl = win.document.getElementById('results');
  search._allResults = [
    { type: 'series-entry', series: 's1', seriesTitle: '系列A', bookCount: 12, url: 'series/s1' },
    { type: 'category-entry', series: 's1', seriesTitle: '系列A', category: '分类B', categoryPrefix: 'cat-b', bookCount: 4, url: 'series/s1/cat-b' },
    { type: 'title', series: 's1', seriesTitle: '系列A', bookTitle: '书C', bookId: 'b1', cover: '', url: 'b1' }
  ];
  search._currentQuery = '系列';
  search._scope = 'title';
  search._displayedCount = 0;
  search._isLoading = false;
  search._renderPage(false);

  const grid = search._resultsEl.querySelector('.bk-search-entry-grid');
  assert.ok(grid, '应渲染入口区域');
  assert.equal(grid.classList.contains('bk-poster-grid'), false, '入口区域不得使用海报网格');

  const cards = grid.querySelectorAll('.bk-search-entry-card');
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.equal(card.classList.contains('bk-poster-card'), false, '入口卡不得使用海报卡样式');
    const cover = card.querySelector('.bk-cover');
    assert.ok(cover.classList.contains('bk-cover--md'), '入口封面应为 md 小封面');
    assert.ok(card.querySelector('.bk-search-entry-name').textContent.trim());
    assert.ok(card.querySelector('.bk-search-entry-count').textContent.trim());
  }
  assert.equal(cards[1].getAttribute('data-category-prefix'), 'cat-b');
  assert.equal(cards[1].querySelector('.bk-search-chapter').textContent, '系列A');

  const book = search._resultsEl.querySelector('.bk-search-item .bk-cover');
  assert.ok(book && book.classList.contains('bk-cover--md'), '普通书籍结果仍为 md 小封面');
  dom.window.close();
});
