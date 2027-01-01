'use strict';
/**
 * reading-stats 纯逻辑单元测试（node:test + JSDOM）
 *
 * 被测目标：
 *   - src/static/js/renderer/renderer-utils.js 尾部新增的统计工具：
 *     字数统计（章节/书籍）、已读章节计数、时长格式化（win.BKStats）
 *   - src/static/js/renderer/renderer-progress.js 尾部新增的阅读时长追踪：
 *     会话累计 / 落盘 / 前后台切换（win.BKStats 扩展）
 *
 * 加载方式：与 tests/lazy-renderer.test.js 同构
 *   JSDOM + vm.runInThisContext，先加载 utils 再加载 progress（保持依赖顺序）。
 * 阅读时长用受控时钟驱动（BKStats.__test.setClock 注入），不碰全局 Date。
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// ── 构造 JSDOM 环境并按加载顺序执行被测模块 ────────────────────────────
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
});
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;
// 被测代码使用裸 localStorage（浏览器习惯），挂到 Node 全局
global.localStorage = dom.window.localStorage;

const utilsSrc = join(__dirname, '..', 'src', 'static', 'js', 'renderer', 'renderer-utils.js');
vm.runInThisContext(readFileSync(utilsSrc, 'utf-8'), { filename: utilsSrc, displayErrors: true });

const progressSrc = join(__dirname, '..', 'src', 'static', 'js', 'renderer', 'renderer-progress.js');
vm.runInThisContext(readFileSync(progressSrc, 'utf-8'), { filename: progressSrc, displayErrors: true });

const S = win.BKStats;
assert.ok(S, 'BKStats 命名空间必须存在（renderer-utils.js）');
assert.equal(typeof S.chapterWordCount, 'function', '字数统计函数必须暴露');
assert.equal(typeof S.startReadingTime, 'function', '阅读时长会话必须暴露（renderer-progress.js 挂载）');

// ── 受控时钟（注入 BKStats.__test.setClock，不碰全局 Date） ────────────────────
const REAL_NOW = Date.now();   // 真实时钟基准（日键清理用）
let now = 1_000_000;
S.__test.setClock(() => now);

function setVisibility(state) {
  Object.defineProperty(document, 'visibilityState', {
    get: () => state,
    configurable: true
  });
}
function fireVisibility() {
  document.dispatchEvent(new window.Event('visibilitychange'));
}

// ── 测试数据构造 ──────────────────────────────────────────────────────────
function mkPara(text) { return { type: 'paragraph', text: text }; }
function mkQuote(html) { return { type: 'quote', html: html }; }
function mkList() {
  return { type: 'list', items: ['第一 项', 'second'], itemHtmls: [null, '<b>sec</b>ond'] };
}
function mkTable() {
  return {
    type: 'table',
    rows: [
      { cells: [{ text: '甲' }, { html: '<i>乙丙</i>' }] },
      { cells: [{ text: ' 丁戊 ' }] }
    ]
  };
}

// ═════════════════════════════════════════════════════════════════════════
// 字数统计
// ═════════════════════════════════════════════════════════════════════════
describe('BKStats.chapterWordCount 章节字数', () => {
  test('字符串内容：按非空白字符计数', () => {
    assert.equal(S.chapterWordCount({ content: '你好 世界  ' }), 4);
    assert.equal(S.chapterWordCount({ content: '' }), 0);
    assert.equal(S.chapterWordCount(null), 0);
  });

  test('结构化内容：paragraph / heading / quote(html) 逐项累计', () => {
    const ch = {
      content: [
        mkPara('神爱世人'),                      // 4
        { type: 'heading', level: 2, text: '纲目' }, // 2
        mkQuote('<b>约10:16</b>')                 // 约开10:16 去标签去空白 = 6
      ]
    };
    assert.equal(S.chapterWordCount(ch), 12);
  });

  test('list 与 table：itemHtmls 优先于 items，单元格 text/html 均计', () => {
    const ch = { content: [mkList(), mkTable()] };
    // list: idx0 用 items[0]（'第一项'3字）；idx1 用 itemHtmls[1]（'second'6字）
    // table: 甲(1) + 乙丙(2) + 丁戌(2) = 5
    assert.equal(S.chapterWordCount(ch), 3 + 6 + 5);
  });

  test('image / separator / pdf_page / mermaid / math 不计字数', () => {
    const ch = {
      content: [
        { type: 'image', src: 'x.png', text: '图片说明' },
        { type: 'separator' },
        { type: 'pdf_page', pageNumber: 1 },
        { type: 'mermaid', text: 'graph TD' },
        { type: 'math', html: '<span>E=mc^2</span>' },
        mkPara('正字')
      ]
    };
    assert.equal(S.chapterWordCount(ch), 2);
  });

  test('HTML 实体解码后计数，标签整体剔除', () => {
    const ch = { content: [mkQuote('&nbsp;&amp;&lt;')] };
    // &nbsp;→空白剔除；&amp;→&；&lt;→< 被视为标签剥离？先解码后去标签
    assert.ok(S.chapterWordCount(ch) >= 1 && S.chapterWordCount(ch) <= 3);
  });
});

describe('BKStats.fmtWordCount 字数格式化', () => {
  test('边界与进位', () => {
    assert.equal(S.fmtWordCount(0), '');
    assert.equal(S.fmtWordCount(999), '999字');
    assert.equal(S.fmtWordCount(10000), '1万字');
    assert.equal(S.fmtWordCount(12345), '1.2万字');
    assert.equal(S.fmtWordCount(123456), '12.3万字');
    assert.equal(S.fmtWordCount(120000), '12万字');
  });
});

describe('BKStats.ensureBookWordCountCache 全书字数缓存', () => {
  beforeEach(() => localStorage.clear());

  test('首次计算并写入缓存，章节数不变时命中缓存', () => {
    const book = { id: 'wc-book1', chapters: [{ content: '字' }, { content: '字字' }] };
    assert.equal(S.ensureBookWordCountCache(book), 3);
    // 缓存命中（改内存数据也不重算）
    book.chapters[0].content = '字字字字字';
    assert.equal(S.ensureBookWordCountCache(book), 3);
    assert.equal(S.getCachedBookWordCount('wc-book1', 2), 3);
  });

  test('章节数变化时缓存失效并重算', () => {
    const book = { id: 'wc-book2', chapters: [{ content: '五字内容' }] };
    assert.equal(S.ensureBookWordCountCache(book), 4);
    book.chapters.push({ content: '补' });
    assert.equal(S.ensureBookWordCountCache(book), 5);
    assert.equal(S.getCachedBookWordCount('wc-book2', 2), 5);
    // 章节数不匹配 → 视为失效
    assert.equal(S.getCachedBookWordCount('wc-book2', 3), -1);
    // 无缓存的书 → -1
    assert.equal(S.getCachedBookWordCount('wc-none', 0), -1);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// 已读章节计数
// ═════════════════════════════════════════════════════════════════════════
describe('BKStats.countAllReadChapters 已读章节计数', () => {
  beforeEach(() => {
    localStorage.clear();
    delete win.BKShelf;
  });

  test('显式标记 ∪ 旧进度兜底（n ≤ bk_progress），与书架口径一致', () => {
    // book-a：标记 3、5 章 + 旧进度 2 → 已读 = {1,2} ∪ {3,5} = 4 章
    localStorage.setItem('bk_chapter_read:book-a/3', '1');
    localStorage.setItem('bk_chapter_read:book-a/5', '1');
    localStorage.setItem('bk_progress:book-a', '2');
    // book-b：仅旧进度 3 → 已读 3 章
    localStorage.setItem('bk_progress:book-b', '3');
    // book-c：仅标记 2、9（超出章数 6 的 9 不计）→ 已读 1 章
    localStorage.setItem('bk_chapter_read:book-c/2', '1');
    localStorage.setItem('bk_chapter_read:book-c/9', '1');
    const books = [
      { id: 'book-a', chapter_count: 10 },
      { id: 'book-b', chapter_count: 5 },
      { id: 'book-c', chapter_count: 6 }
    ];
    assert.equal(S.countAllReadChapters(books), 4 + 3 + 1);
  });

  test('正文与出处交替时按目录位置统计，续读仍使用原章号', () => {
    const book = { id: 'paired', chapter_count: 4, chapter_order: [1, 3, 2, 4] };
    localStorage.setItem('bk_progress:paired', '3');
    assert.equal(S.chapterPosition(book, 3), 2);
    assert.equal(S.countAllReadChapters([book]), 2);
    assert.equal(_isChapterReadByScroll('paired', 2, book), false);
    assert.equal(_isChapterReadByScroll('paired', 3, book), true);
    localStorage.setItem('bk_chapter_read:paired/2', '1');
    assert.equal(S.countAllReadChapters([book]), 3);
    localStorage.setItem('bk_progress:paired', '2');
    assert.equal(S.countAllReadChapters([book]), 3);
  });

  test('缺页留号不占已读篇数，尾章号大于篇数仍计入', () => {
    const book = { id: 'partial', chapter_count: 3, chapter_order: [1, 4, 5] };
    localStorage.setItem('bk_progress:partial', '4');
    localStorage.setItem('bk_chapter_read:partial/5', '1');
    assert.equal(_chapterNumberAt(book, 2), 4);
    assert.equal(_isChapterReadByScroll('partial', 2, book), false);
    assert.equal(S.countAllReadChapters([book]), 3);
  });

  test('BKShelf 标记读完的书按全部章节计', () => {
    localStorage.setItem('bk_chapter_read:book-d/2', '1');
    win.BKShelf = { isRead: (id) => id === 'book-d' };
    const books = [{ id: 'book-d', chapter_count: 8 }, { id: 'book-e', chapter_count: 4 }];
    assert.equal(S.countAllReadChapters(books), 8);
  });

  test('无任何数据时为 0', () => {
    assert.equal(S.countAllReadChapters([{ id: 'x', chapter_count: 3 }]), 0);
    assert.equal(S.countAllReadChapters([]), 0);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// 阅读时长格式化
// ═════════════════════════════════════════════════════════════════════════
describe('阅读时长格式化', () => {
  test('紧凑格式（统计卡）：35分 / 12.5时', () => {
    assert.equal(S.fmtReadTimeCompact(0), '0分');
    assert.equal(S.fmtReadTimeCompact(59), '1分');
    assert.equal(S.fmtReadTimeCompact(35 * 60), '35分');
    assert.equal(S.fmtReadTimeCompact(3600), '1时');
    assert.equal(S.fmtReadTimeCompact(43999), '12.2时');
    assert.equal(S.fmtReadTimeCompact(43200), '12时');
  });
  test('完整格式（详情）：12时34分', () => {
    assert.equal(S.fmtReadTime(0), '0分');
    assert.equal(S.fmtReadTime(59), '1分');
    assert.equal(S.fmtReadTime(3600), '1时');
    assert.equal(S.fmtReadTime(3720), '1时2分');
    assert.equal(S.fmtReadTime(45240), '12时34分');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// 阅读时长追踪（受控时钟）
// ═════════════════════════════════════════════════════════════════════════
describe('BKStats 阅读时长会话', () => {
  beforeEach(() => {
    localStorage.clear();
    setVisibility('visible');
    now = 1_000_000;
    // 模拟阅读视图：engaged() 要求 body 带 bk-reading-page
    document.body.classList.add('bk-reading-page');
    // 每次用例前重新注入受控时钟
    // （node:test 会对测试文件做收集/执行两轮评估，模块级注入会被第二轮
    //   重新加载的 vm 脚本重置为原生 Date.now，故必须在回调内注入）
    S.__test.setClock(() => now);
    S.stopReadingTime();
    localStorage.removeItem('bk_readtime_total');
    localStorage.removeItem('bk_readtime_day:' + new Date().toISOString().slice(0, 10));
  });
  afterEach(() => {
    S.stopReadingTime();
    setVisibility('visible');
    document.body.classList.remove('bk-reading-page');
    const so = document.querySelector('.bk-search-overlay');
    if (so && so.parentNode) so.parentNode.removeChild(so);
  });

  test('前台持续阅读：对账累计、满 60s 落盘、结束结算尾款', () => {
    S.startReadingTime('bk1');
    now += 30_000;
    S.__test.tick();               // pending 30s
    now += 31_000;
    S.__test.tick();               // pending 61s ≥ 60s → 落盘 61s
    assert.equal(S.getTotalReadSecs(), 61);
    assert.equal(S.getTodayReadSecs(), 61);
    now += 5_000;
    S.stopReadingTime();           // 结算尾款 5s
    assert.equal(S.getTotalReadSecs(), 66);
    assert.equal(S.__test.session(), null, '结束后会话应为空');
  });
  test('切后台立即结算暂停，回前台续计且不计后台时长', () => {
    S.startReadingTime('bk2');
    now += 10_000;
    setVisibility('hidden');
    fireVisibility();              // 结算 10s 并落盘
    assert.equal(S.getTotalReadSecs(), 10);
    now += 60_000;                 // 后台 60s：不计
    S.__test.tick();                // hidden → 不累计，仅推进基准
    assert.equal(S.getTotalReadSecs(), 10);
    setVisibility('visible');
    fireVisibility();              // 恢复基准
    now += 10_000;
    S.stopReadingTime();           // +10s
    assert.equal(S.getTotalReadSecs(), 20);
  });

  test('时钟跳变（>120s）不计入，防止休眠误计', () => {
    S.startReadingTime('bk3');
    now += 300_000;                // 5 分钟跳变 > MAX_DELTA
    S.__test.tick();
    assert.equal(S.getTotalReadSecs(), 0);
    now += 8_000;
    S.stopReadingTime();
    assert.equal(S.getTotalReadSecs(), 8);
  });

  test('同书重入延续会话，跨书重开重置', () => {
    S.startReadingTime('bk4');
    now += 20_000;
    S.startReadingTime('bk4');    // 同书：延续（不清零）
    const sess = S.__test.session();
    assert.equal(sess.bookId, 'bk4');
    now += 40_000;
    S.startReadingTime('bk5');    // 跨书：先结算 bk4（60s）再重开
    assert.equal(S.getTotalReadSecs(), 60);
    now += 10_000;
    S.stopReadingTime();
    assert.equal(S.getTotalReadSecs(), 70);
  });

  test('隐藏期间 tick 不推进基准，回前台不重复计入（审查修复回归）', () => {
    S.startReadingTime('bk7');
    now += 10_000;
    setVisibility('hidden');
    fireVisibility();              // 暂停：结算 10s，lastTs=0
    assert.equal(S.getTotalReadSecs(), 10);
    now += 50_000;                 // 隐藏期间 tick 到达
    S.__test.tick();               // 失焦且 lastTs=0 → 不累计、不推进基准
    assert.equal(S.__test.session().lastTs, 0, '隐藏期 tick 不得推进基准');
    now += 5_000;
    S.__test.tick();
    setVisibility('visible');
    fireVisibility();              // 恢复：lastTs = 当前
    now += 10_000;
    S.__test.tick();               // 计入可见的 10s
    now += 2_000;
    S.stopReadingTime();           // +2s
    // 正确 = 10 + 12 = 22；若隐藏期被推进基准则会多计 55s
    assert.equal(S.getTotalReadSecs(), 22);
  });

  test('离开阅读页暂停，回到阅读页恢复（轮询路径）', () => {
    S.startReadingTime('bk8');
    now += 10_000;
    S.__test.tick();               // 在读 10s，lastTs 推进
    document.body.classList.remove('bk-reading-page');   // 离开阅读视图
    now += 2_000;
    S.__test.tick();               // 失焦 → 暂停（轮询粒度：多计 ≤ 一个 tick 间隔）
    assert.equal(S.getTotalReadSecs(), 12, '10s 在读 + 2s 轮询粒度');
    now += 20_000;                 // 离开期间
    S.__test.tick();               // 仍失焦 → 不计
    assert.equal(S.getTotalReadSecs(), 12);
    document.body.classList.add('bk-reading-page');      // 回到阅读视图
    now += 10_000;
    S.__test.tick();               // engaged 且 lastTs=0 → 仅恢复基准
    now += 10_000;
    S.__test.tick();               // 计入 10s
    S.stopReadingTime();
    assert.equal(S.getTotalReadSecs(), 22);
  });

  test('搜索浮层打开暂停计时，关闭恢复', () => {
    S.startReadingTime('bk9');
    now += 10_000;
    S.__test.tick();               // 在读 10s
    const ov = document.createElement('div');
    ov.className = 'bk-search-overlay';
    ov.style.display = 'block';
    document.body.appendChild(ov);                       // 打开搜索浮层
    now += 2_000;
    S.__test.tick();               // 失焦 → 暂停（轮询粒度）
    assert.equal(S.getTotalReadSecs(), 12);
    now += 15_000;                 // 浮层期间
    S.__test.tick();
    assert.equal(S.getTotalReadSecs(), 12);
    ov.style.display = 'none';                           // 关闭浮层
    now += 10_000;
    S.__test.tick();               // 恢复基准
    now += 10_000;
    S.__test.tick();               // 计入 10s
    S.stopReadingTime();
    assert.equal(S.getTotalReadSecs(), 22);
  });

  test('后台中开书以暂停态起步，不计后台停留', () => {
    setVisibility('hidden');
    S.startReadingTime('bk10');   // engaged=false → lastTs=0
    assert.equal(S.__test.session().lastTs, 0, '后台开书应为暂停态');
    now += 30_000;                 // 后台 30s
    S.__test.tick();
    assert.equal(S.getTotalReadSecs(), 0);
    setVisibility('visible');
    fireVisibility();              // 恢复基准
    now += 10_000;
    S.stopReadingTime();
    assert.equal(S.getTotalReadSecs(), 10);
  });

  test('日键清理：30 天前的旧日键被移除，保留近期键', () => {
    const d = new Date();
    const pad = (n) => (n < 10 ? '0' + n : String(n));
    const key = (dt) => dt.getFullYear() + '-' + pad(dt.getMonth() + 1) + '-' + pad(dt.getDate());
    const old = new Date(d.getTime() - 40 * 86400000);
    localStorage.setItem('bk_readtime_day:' + key(old), '100');
    localStorage.setItem('bk_readtime_day:' + key(d), '5');
    // 清理判定用真实时钟（受控时钟冻结在 1970 会使 cutoff 恒负）
    S.__test.setClock(() => REAL_NOW);
    S.startReadingTime('bk6');    // 启动时清理旧键
    S.stopReadingTime();
    S.__test.setClock(() => now); // 还原受控时钟
    assert.equal(localStorage.getItem('bk_readtime_day:' + key(old)), null);
    assert.equal(localStorage.getItem('bk_readtime_day:' + key(d)), '5');
  });
});

// 还原注入时钟（防止影响同进程后续代码）
S.__test.setClock(Date.now);
