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

test('书城区分目录总数和实收篇数，首次下载不强制打开缺失的第 1 章', async (t) => {
  const dom = setup('<body><div id="homeView"></div></body>');
  t.after(() => dom.window.close());
  const win = dom.window;
  const book = { id: 'guide', series: 'sy_auto', title: '圣经导读', chapter_count: 3,
    catalog_chapter_count: 62, chapter_order: [49, 58, 62] };
  const paths = [];
  Object.assign(win, {
    _zlBooks: [book], _zlDownloadedIds: [], _zlSeries: [], _zlDmReady: true,
    escText: String, escAttr: String, _getSeriesColor: () => '', _coverHTML: () => '',
    _sourceLabel: () => '', _sourceBadgeHTML: () => '', getReadingProgress: () => 0,
    BKRenderer: { claimDownloadNavigate() {}, isClaimedDownloadNavigate: () => true },
    DataManager: { downloadBook: async () => {} }, BKRouter: { navigate: path => paths.push(path) },
    setTimeout: fn => fn()
  });
  load(win, ['renderer', 'renderer-city-helpers.js']);
  const card = data => win._buildBookCard(data, { cityBook: true });
  assert.match(card(book), /已收录 3\/62 章/);
  assert.match(card({ ...book, catalog_chapter_count: undefined }), /共 3 章/);
  win._handleBookClick(book.id, book.series);
  await Promise.resolve();
  assert.deepEqual(paths, ['guide']);
  win.getReadingProgress = () => 58;
  win._handleBookClick(book.id, book.series);
  assert.deepEqual(paths, ['guide', 'guide/58']);
});

test('乱序书首次阅读从目录首篇开始，保留指向末篇的旧进度', async (t) => {
  const dom = setup('<body><div id="app"></div></body>');
  t.after(() => dom.window.close());
  const win = dom.window;
  const paths = [];
  for (const name of ['_doResync', '_onResyncClick', '_findBookById', '_initTocDrawerEvents',
    '_bindResyncHandler', '_coverHTML', '_getSeriesColor', 'renderContentItem', 'showApp',
    '_stopReadTimeSession', 'stopScrollTracking', '_removeReadingShortcuts', '_exitSplitMode', '_cleanupPdfCache']) {
    win[name] = () => {};
  }
  Object.assign(win, {
    getApp: () => win.document.getElementById('app'), _getUniqueChapters: chapters => chapters,
    loadBook: async () => ({ chapters: [{ number: 2 }, { number: 3 }, { number: 1 }] }),
    BKRouter: { navigateReplace: path => paths.push(path) }
  });
  load(win, ['renderer', 'renderer-api.js']);
  for (const progress of [0, 1, 99]) {
    win.getReadingProgress = () => progress;
    win.BKRenderer.renderChapterList('book');
    await Promise.resolve();
  }
  assert.deepEqual(paths, ['book/2', 'book/1', 'book/2']);
});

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

test('纲目页签按阅读位置高亮对应纲目', () => {
  const dom = setup(`
    <body>
      <div id="chapterContent">
        <h2 class="bk-heading">第二纲</h2>
        <h2 class="bk-heading">第三纲</h2>
      </div>
      <div id="bk-mp-pane-outline">
        <ul class="bk-mp-outline-list">
          <li class="bk-mp-outline-item" data-outline-index="0"><span class="bk-mp-outline-text">第一纲</span></li>
          <li class="bk-mp-outline-item" data-outline-index="1"><span class="bk-mp-outline-text">第二纲</span></li>
          <li class="bk-mp-outline-item" data-outline-index="2"><span class="bk-mp-outline-text">第三纲</span></li>
        </ul>
      </div>
    </body>
  `);
  const win = dom.window;
  const headings = win.document.querySelectorAll('.bk-heading');
  [-20, 140].forEach((top, index) => {
    headings[index].getBoundingClientRect = () => ({ top });
  });
  load(win, ['mark-panel', 'mark-panel.js']);
  win.BK.MarkPanel._readerType = 'epub';

  const pane = win.document.getElementById('bk-mp-pane-outline');
  win.BK.MarkPanel._highlightCurrentOutlineItem(pane);

  const items = pane.querySelectorAll('.bk-mp-outline-item');
  assert.equal(items[0].classList.contains('is-current'), false);
  assert.equal(items[1].classList.contains('is-current'), true);
  assert.equal(items[1].getAttribute('aria-current'), 'location');
  assert.equal(items[2].classList.contains('is-current'), false);

  dom.window.close();
});
