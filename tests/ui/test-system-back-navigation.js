'use strict';

// 使用真实路由、回退栈、阅读器和浏览器历史；只替代设备桥与书籍数据源。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { JSDOM } = require('jsdom');

const modules = ['back-stack', 'router', 'search',
  ...['shared', 'utils', 'data', 'progress', 'content', 'carousel', 'city-helpers',
    'toc-drawer', 'shelf', 'city', 'api'].map(name => 'renderer/renderer-' + name),
  'nav-stack/nav-back', 'nav-stack/nav-float-bar'];
function load(w, names) {
  for (const name of names) {
    const script = w.document.createElement('script');
    script.textContent = readFileSync(join(__dirname, '../../src/static/js', name + '.js'), 'utf8');
    w.document.body.appendChild(script);
  }
}
const book = { id: '测试书', title: '示例', series: 'books', category: '甲', category_prefix: '1',
  chapters: [1, 2].map(number => ({ number, title: '章' + number, content: '正文' + number })) };

function create(t, { hash = '', native = false, pwa = false } = {}) {
  const { window: w } = new JSDOM('<div id="homeView"></div><div id="app"></div>', {
    url: 'https://localhost/books/?lang=zh' + hash, pretendToBeVisual: true, runScripts: 'dangerously'
  });
  t.after(() => w.close());
  w.console.log = () => {};
  w.matchMedia = query => ({ matches: pwa && query === '(display-mode: standalone)' });
  w.scrollTo = (x, y) => { w.scrollY = y; };
  w.exits = 0;
  w.Capacitor = { isNativePlatform: () => native, Plugins: { App: {
    addListener(name, listener) {
      assert.equal(native, true, 'Web/PWA 不注册原生监听器');
      assert.equal(name, 'backButton');
      assert.equal(w.pressBack, undefined, '只允许一个原生监听器');
      w.pressBack = () => listener({ canGoBack: false });
    },
    exitApp() { w.exits++; }
  } } };
  load(w, modules);
  w._zlDmReady = true;
  w._zlSeries = [{ id: 'books', title: '测试系列', count: 2 }];
  w._zlBooks = [book, { ...book, id: '二', category: '乙', category_prefix: '2' }];
  w.BKShelf = { all: () => [{ bookId: book.id }] };
  w._bookCacheSet(book.id, book);
  return w;
}

async function traverse(w, trigger = () => w.history.back(), steps = 1) {
  const landed = new Promise(resolve => w.addEventListener('popstate', function onPop() {
    if (--steps > 0) return;
    w.removeEventListener('popstate', onPop);
    resolve();
  }));
  trigger();
  await landed;
  await delay(0); // hashchange 和已缓存书籍的 Promise 回调
}

function checkShelf(w) {
  assert.equal(w.exits, 0);
  assert.equal(w.location.hash, '#/shelf');
  assert.equal(w.__bkCurrentPath, 'shelf');
  assert.equal(w.localStorage.getItem('bk_last_route'), 'shelf');
  assert.equal(w.location.search, '?lang=zh');
  assert.ok(w.document.querySelector('.bk-shelf-page'));
  assert.ok(!w.document.body.classList.contains('bk-reading-page'));
}

test('Android：书架打开、切章、返回保存位置；只有再按顶层系统键才退出', async t => {
  const w = create(t, { native: true });
  w.BKRouter.start();
  w.BKNavStack.initHomePage();
  w.document.querySelector('.bk-shelf-row').click();
  await delay(0);
  assert.equal(w.__bkCurrentPath, '测试书/1');
  w.BKRouter.navigate('测试书/2');
  await delay(0);
  assert.equal(w.history.length, 2);
  w.document.querySelector('#carouselPageCurr').scrollTop = 321;
  await traverse(w, w.pressBack);
  checkShelf(w);
  assert.equal(w.localStorage.getItem('bk_scroll:测试书/2'), '321');
  await delay(60);
  w.pressBack();
  assert.equal(w.exits, 1);
});

test('Android：打开书籍即按返回，迟到的加载结果不会重开阅读或写入进度', async t => {
  const w = create(t, { native: true });
  w.BKRouter.start();
  let finish;
  w.loadBook = () => new Promise(resolve => { finish = resolve; });
  w.BKRouter.navigate('slow');
  assert.equal(w.__bkCurrentPath, 'slow');
  await traverse(w, w.pressBack);
  finish(book);
  await delay(0);
  checkShelf(w);
  assert.equal(w.localStorage.getItem('bk_progress:slow'), null);
});

test('Android：阅读地址和缓存路由不一致、站内历史丢失时只回书架', async t => {
  const w = create(t, { native: true });
  w.BKRouter.start();
  w.history.replaceState(null, '', '#/测试书/2');
  assert.equal(w.__bkCurrentPath, 'shelf');
  w.pressBack();
  checkShelf(w);
});

test('Android：系统键连按只关一个弹层；搜索重开后仍能先关闭', async t => {
  const w = create(t, { native: true, hash: '#/测试书/1' });
  w.BKRouter.start();
  await delay(0);
  w.BKSearch.open();
  w.BK.openDialog({ id: 'nested', html: '详情' });
  await traverse(w, () => { w.pressBack(); w.pressBack(); });
  assert.equal(w.document.querySelector('#nested.show'), null, '退场动画期间已隐藏');
  assert.equal(w.BK.backStack.size(), 1);
  await traverse(w);
  w.BKSearch.open();
  assert.equal(w.BK.backStack.size(), 1);
  await traverse(w);
  assert.equal(w.BKSearch._modal.style.display, 'none');
  assert.equal(w.document.body.classList.contains('bk-scroll-locked'), false);
  assert.equal(w.__bkCurrentPath, '测试书/1');
  await traverse(w);
  checkShelf(w);
});

test('PWA：冷启动恢复，切章与弹层跳转不留下旧正文，前进可重新打开', async t => {
  const w = create(t, { pwa: true });
  w.localStorage.setItem('bk_last_route', '测试书/1');
  w.BKRouter.start();
  await delay(0);
  const panel = w.BK.openDialog({ id: 'toc', html: '目录' });
  await traverse(w, () => { w.BKRouter.navigate('测试书/2'); panel.close(); });
  assert.equal(w.__bkCurrentPath, '测试书/2');
  assert.equal(w.BK.backStack.size(), 0);
  await traverse(w);
  checkShelf(w);
  await traverse(w, () => w.history.forward());
  assert.equal(w.__bkCurrentPath, '测试书/2');
  assert.ok(w.document.querySelector('#chapterContent'));
});

test('Web：弹层主动关闭后立即导航，不能被异步 back 拉回上一页', async t => {
  const w = create(t);
  w.BKRouter.start();
  w.BKSearch.open();
  await traverse(w, () => { w.BKSearch.close(); w.BKRouter.navigate('测试书/1'); });
  assert.equal(w.__bkCurrentPath, '测试书/1');
  await traverse(w);
  checkShelf(w);
});

test('经文弹框：逐层返回、一次关闭多层、重开都不残留历史或滚动锁', async t => {
  const w = create(t, { hash: '#/测试书/1' });
  w.BKRouter.start();
  await delay(0);
  load(w, ['shared', 'dom', 'render', 'events'].map(name => 'scripture-popup/sp-' + name));
  w.BK_BIBLE_TEXT_READY = true;
  w.openModal('创1:1');
  w.navPush({ type: 'verses', refs: '创1:2' });
  await traverse(w);
  assert.equal(w.document.querySelector('.scripture-popup-title').textContent, '创1:1');
  w.navPush({ type: 'verses', refs: '创1:3' });
  await traverse(w, () => w.document.querySelector('.scripture-popup-close').click(), 2);
  assert.equal(w.history.state.bkRoute, 1);
  assert.equal(w.BK.backStack.size(), 0);
  assert.equal(w.document.body.classList.contains('bk-scroll-locked'), false);
  w.openModal('创1:1');
  assert.ok(w.document.body.classList.contains('bk-scroll-locked'));
  await traverse(w);
  assert.equal(w.document.body.classList.contains('bk-scroll-locked'), false);
  await traverse(w);
  checkShelf(w);
});

test('Android：PDF 连续阅读和文字重排加载中返回，旧任务不再创建视图或遮罩', async t => {
  const w = create(t, { native: true, hash: '#/pdf/1' });
  load(w, ['pdf-state', 'pdf-core', 'pdf-reflow', 'renderer-pdf'].map(name => 'renderer/pdf/' + name));
  const { core, state, reflow } = w.BKPdf._internal;
  const chapter = { number: 1, content: [{ type: 'pdf_page', pdfBookId: 'pdf', pageNumber: 1 }] };
  w._bookCacheSet('pdf', { id: 'pdf', title: 'PDF', chapters: [chapter] });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  core.getPdfDoc = () => pending;
  w.BKRouter.start();
  await delay(0);
  assert.equal(state.currentBookId(), 'pdf');
  assert.ok(w.document.body.classList.contains('bk-pdf-reading'));
  await traverse(w, w.pressBack);
  checkShelf(w);
  assert.equal(state.currentBookId(), null);
  assert.equal(w.document.body.classList.contains('bk-pdf-reading'), false);
  w.BKRouter.navigate('pdf/1');
  await delay(0);
  w.BKPdf.setMode('reflow');
  assert.ok(reflow.isLoading());
  assert.ok(w.document.getElementById('bkPdfSwitchMask'));
  await traverse(w);
  assert.equal(reflow.isLoading(), false);
  let pageRequests = 0;
  finish({ numPages: 3, getPage() { pageRequests++; return Promise.reject(new Error('已退出')); } });
  await delay(0);
  assert.equal(pageRequests, 0);
  assert.equal(state.totalPages(), 0);
  assert.equal(w.document.querySelector('#bkPdfSwitchMask, #bkPdfContinuousView, #bkPdfReflowView'), null);
  checkShelf(w);
});

test('阅读图片、书架筛选和编辑各自先消费一次返回，连续操作不残留栈项', async t => {
  const w = create(t, { hash: '#/测试书/1' });
  w.BKRouter.start();
  await delay(0);
  w._openLightbox('sample.png', '封面');
  await traverse(w);
  assert.equal(w.document.querySelector('.bk-lightbox-active'), null);
  assert.equal(w.__bkCurrentPath, '测试书/1');
  await traverse(w, () => w.BKNavStack.back());
  checkShelf(w);
  w.document.querySelector('#shelfFilterBtn').click();
  await traverse(w);
  assert.equal(w.document.querySelector('#shelfFilterBtn').getAttribute('aria-expanded'), 'false');
  w.document.querySelector('#shelfEditBtn').click();
  assert.ok(w.document.querySelector('.bk-shelf-page.is-editing'));
  await traverse(w);
  assert.equal(w.document.querySelector('.bk-shelf-page.is-editing'), null);
  assert.equal(w.BK.backStack.size(), 0);
  checkShelf(w);
});

test('横滑动画期间退书，旧 transitionend 不得重新切回正文', async t => {
  const w = create(t, { hash: '#/测试书/1' });
  w.BKRouter.start();
  await delay(0);
  const track = w.document.querySelector('.bk-carousel-track');
  for (const [type, x] of [['touchstart', 300], ['touchmove', 100], ['touchend', 100]]) {
    const ev = new w.Event(type, { bubbles: true, cancelable: true });
    ev.touches = ev.changedTouches = [{ clientX: x, clientY: 300, identifier: 0 }];
    w.document.querySelector('#chapterContent').dispatchEvent(ev);
  }
  assert.ok(w._swipeAnimating);
  await traverse(w);
  track.dispatchEvent(Object.assign(new w.Event('transitionend'), { propertyName: 'transform' }));
  assert.equal(w._swipeAnimating, false);
  assert.equal(w.localStorage.getItem('bk_progress:测试书'), '1');
  checkShelf(w);
});

test('Web：弹层打开时刷新，回收无主条目，保留书城来源，不能退回旧阅读页', async t => {
  const w = create(t);
  w.history.replaceState({ bkRoute: 0 }, '', '#/shelf');
  w.history.pushState({ bkRoute: 1 }, '', '#/city');
  w.history.pushState({ bkRoute: 2 }, '', '#/测试书/1');
  w.history.pushState({ bkBack: true, bkBackId: 1 }, '');
  await traverse(w, () => w.BKRouter.start());
  assert.equal(w.history.state.bkRoute, 2);
  await traverse(w);
  assert.equal(w.__bkCurrentPath, 'city');
  await traverse(w);
  checkShelf(w);
  assert.equal(w.history.state.bkRoute, 0);
});

test('刷新后索引尚未加载就返回书城，数据就绪时仍还原原分类', async t => {
  const w = create(t, { pwa: true });
  w._zlDmReady = false;
  let finish;
  w.DataManager = {
    setBaseUrl() {}, getDownloadedBookIds: async () => [],
    loadIndex: () => new Promise(resolve => { finish = resolve; }),
    getBook: async () => book
  };
  w.history.replaceState({ bkRoute: 0 }, '', '#/city');
  w.history.pushState({ bkRoute: 1, bkCity: { series: 'books', category: '甲', prefix: '1', depth: 1 } }, '');
  w.history.pushState({ bkRoute: 2 }, '', '#/slow/1');
  w.BKRouter.start();
  await traverse(w);
  finish({ series: w._zlSeries, books: w._zlBooks });
  await w._bkDataReady;
  await delay(0);
  assert.equal(w.__bkCurrentPath, 'city');
  assert.ok(w.document.querySelector('.bk-city-book-grid .book-link[data-book-id="测试书"]'));
  assert.equal(w.document.querySelector('#chapterContent'), null);
});

test('Web：输入框、组合键不触发退书，Esc 先关弹层，阅读错误页也能返回', async t => {
  const w = create(t, { hash: '#/测试书/999' });
  w.BKRouter.start();
  await delay(0);
  assert.ok(w.document.querySelector('.bk-error'));
  const esc = (target, opts) => target.dispatchEvent(new w.KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, key: 'Escape', ...opts
  }));
  const input = w.document.body.appendChild(w.document.createElement('input'));
  assert.equal(esc(input), true);
  assert.equal(esc(w.document, { isComposing: true }), true);
  w.BKSearch.open();
  await traverse(w, () => esc(w.BKSearch._input));
  assert.equal(w.__bkCurrentPath, '测试书/999');
  await delay(60);
  await traverse(w, () => esc(w.document));
  checkShelf(w);
});

test('书城多级下钻：阅读返回原 DOM，后退逐级消费，前进恢复同 hash 的下级', async t => {
  const w = create(t, { pwa: true });
  w.BKRouter.start();
  w.BKRouter.navigate('city');
  w.document.querySelector('.series-catalog-card').click();
  w.document.querySelector('.category-card').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const list = w.document.querySelector('.bk-city-book-grid');
  assert.ok(list);
  w.BKRouter.navigate('测试书/2');
  await traverse(w);
  assert.equal(w.document.querySelector('.bk-city-book-grid'), list);
  await traverse(w);
  assert.ok(w.document.querySelector('.category-card'));
  await traverse(w);
  assert.ok(w.document.querySelector('.series-catalog-card'));
  await traverse(w, () => w.history.forward());
  assert.ok(w.document.querySelector('.category-card'));
  await traverse(w);
  await traverse(w);
  checkShelf(w);
});
