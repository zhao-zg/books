'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const { JSDOM } = require('jsdom');

function setup(html) {
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
    pretendToBeVisual: true,
    runScripts: 'dangerously'
  });
  dom.window.win = dom.window;
  return dom;
}

function load(win, path) {
  const script = win.document.createElement('script');
  script.textContent = readFileSync(join(__dirname, '..', 'src', 'static', 'js', ...path), 'utf8');
  win.document.body.appendChild(script);
}

test('重新渲染后监听当前页面，而不是已移除的旧轮播页面', () => {
  const dom = setup('<body class="bk-reading-page"><div id="bkReadingProgress"></div><div id="carouselPageCurr"></div></body>');
  const win = dom.window;
  win.requestAnimationFrame = fn => { fn(); return 1; };
  load(win, ['renderer', 'renderer-data.js']);
  load(win, ['renderer', 'renderer-progress.js']);

  const oldPage = win.document.getElementById('carouselPageCurr');
  win._carouselPages = { curr: oldPage };
  oldPage.remove();
  const page = win.document.createElement('div');
  page.id = 'carouselPageCurr';
  Object.defineProperties(page, {
    scrollHeight: { value: 1000 },
    clientHeight: { value: 200 }
  });
  win.document.body.appendChild(page);
  win._carouselBookId = 'book';
  win._carouselChapterNum = 2;
  win._carouselUniqueChapters = [{ number: 1 }, { number: 2 }];

  win.startScrollTracking('book/2');
  page.scrollTop = 400;
  page.dispatchEvent(new win.Event('scroll'));
  assert.equal(win.document.getElementById('bkReadingProgress').style.width, '50%');
  win.stopScrollTracking();
  assert.equal(win.localStorage.getItem('bk_scroll:book/2'), '400');
  win.clearTimeout(win._scrollSaveTimer);
  dom.window.close();
});

test('纲目来自指定章节的完整数据，而不是上一章或部分渲染的正文', async () => {
  const dom = setup('<body><div id="chapterContent"><h2 class="bk-heading bk-h2">第一篇纲目</h2></div></body>');
  const win = dom.window;
  win.__bkCurrentPath = 'book/2';
  win.loadBook = async () => ({
    chapters: [
      { number: 1, content: [{ type: 'heading', text: '第一篇纲目' }] },
      { number: 2, content: [
        { type: 'paragraph', text: '正文' },
        { type: 'heading', text: '第二篇纲目一', level: 2 },
        { type: 'paragraph', text: '正文' },
        { type: 'heading', text: '第二篇纲目二', html: '<b>第二篇纲目二</b>', level: 3 }
      ] }
    ]
  });
  load(win, ['mark-panel', 'adapters', 'epub-adapter.js']);
  const toc = win.BK.MarkPanelAdapters.EpubAdapter.toc;
  const outlines = await toc.getOutlines('book', 2);
  assert.deepEqual(Array.from(outlines, item => [item.text, item.level, item.index]), [
    ['第二篇纲目一', 2, 0],
    ['第二篇纲目二', 3, 1]
  ]);
  assert.equal((await toc.getOutlines('book', 1))[0].text, '第一篇纲目');
  dom.window.close();
});

test('目录忽略其他书的旧抽屉，并按当前路由高亮章节', async () => {
  const dom = setup('<body><a class="bk-toc-chapter-item" data-nav="old/1"><span class="bk-toc-chapter-num">1</span></a></body>');
  const win = dom.window;
  win.__bkCurrentPath = 'book/2';
  win.getReadingProgress = () => 1;
  win.loadBook = async () => ({
    chapters: [{ number: 1, title: '第一篇' }, { number: 2, title: '第二篇' }]
  });
  load(win, ['mark-panel', 'adapters', 'epub-adapter.js']);
  const items = await win.BK.MarkPanelAdapters.EpubAdapter.toc.getItems();
  assert.deepEqual(Array.from(items, item => [item.title, item.isActive]), [
    ['第一篇', false],
    ['第二篇', true]
  ]);
  dom.window.close();
});

test('字符串章节按渲染后的标题提取纲目', async () => {
  const dom = setup('<body></body>');
  const win = dom.window;
  win.__bkCurrentPath = 'book/2';
  win.loadBook = async () => ({
    chapters: [{ number: 2, content: '## 第二篇纲目' }]
  });
  win.renderChapterContent = () => '<h2 class="bk-heading bk-h2">第二篇纲目</h2>';
  load(win, ['mark-panel', 'adapters', 'epub-adapter.js']);
  const outlines = await win.BK.MarkPanelAdapters.EpubAdapter.toc.getOutlines('book', 2);
  assert.deepEqual(Array.from(outlines, item => [item.text, item.level, item.index]), [
    ['第二篇纲目', 2, 0]
  ]);
  dom.window.close();
});

test('展开当前章节时按阅读位置高亮对应纲目', () => {
  const dom = setup(`
    <body>
      <div id="chapterContent">
        <h2 class="bk-heading">第二纲</h2>
        <h2 class="bk-heading">第三纲</h2>
      </div>
      <li class="bk-mp-toc-current">
        <ul class="bk-mp-toc-outline">
          <li class="bk-mp-toc-outline-item" data-outline-index="0"><span class="bk-mp-toc-outline-text">第一纲</span></li>
          <li class="bk-mp-toc-outline-item" data-outline-index="1"><span class="bk-mp-toc-outline-text">第二纲</span></li>
          <li class="bk-mp-toc-outline-item" data-outline-index="2"><span class="bk-mp-toc-outline-text">第三纲</span></li>
        </ul>
      </li>
    </body>
  `);
  const win = dom.window;
  const headings = win.document.querySelectorAll('.bk-heading');
  [-20, 140].forEach((top, index) => {
    headings[index].getBoundingClientRect = () => ({ top });
  });
  load(win, ['mark-panel', 'mark-panel.js']);

  const chapter = win.document.querySelector('.bk-mp-toc-current');
  const outline = win.document.querySelector('.bk-mp-toc-outline');
  win.BK.MarkPanel._highlightCurrentOutline(chapter, outline);

  const items = outline.querySelectorAll('.bk-mp-toc-outline-item');
  assert.equal(items[0].classList.contains('is-current'), false);
  assert.equal(items[1].classList.contains('is-current'), true);
  assert.equal(items[1].getAttribute('aria-current'), 'location');
  assert.equal(items[2].classList.contains('is-current'), false);

  dom.window.close();
});
