'use strict';
/**
 * 全文内容索引章节文本提取 + 旧索引重建 单元测试（node:test + JSDOM）
 *
 * 被测目标：src/static/js/data-manager/dm-api.js
 *   - _chapterText（经 buildContentIndex 产出 chapters[].c 间接验证）
 *       ★ 修复：旧版仅收集块 text 字段，list（只有 items）/ table（rows.cells）/
 *         footnotes_section（footnoteRefs）/ 纯 html 的 math 等块全部丢失，
 *         导致这些正文内容搜不到。
 *   - entry.v 版本标记 + _rebuildLegacyContentIndexes 旧索引后台重建 + 孤儿清理
 *   - 重建完成后派发 bk:content-index-rebuilt 事件（search.js 自动重查）
 *
 * 加载方式：与 book-convert.test.js 同构的 JSDOM + vm.runInThisContext；
 *           按 index.html 的 <script> 顺序加载全部 dm-*.js 片段（共享全局作用域），
 *           mock localforage（in-memory store）。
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
// vm 上下文是 node global：dm-api.js 里 `new CustomEvent(...)` 需要全局可见
global.CustomEvent = dom.window.CustomEvent;

// ── mock localforage（in-memory store） ─────────────────────────────────
function makeFakeStore() {
  const map = new Map();
  return {
    map,
    getItem: (k) => Promise.resolve(map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, v); return Promise.resolve(); },
    removeItem: (k) => { map.delete(k); return Promise.resolve(); },
    keys: () => Promise.resolve(Array.from(map.keys()))
  };
}
global.localforage = { createInstance: function () { return makeFakeStore(); } };

// ── 按 index.html 顺序加载 dm-*.js 片段（共享全局作用域） ───────────────
const DM_DIR = join(__dirname, '..', 'src', 'static', 'js', 'data-manager');
const LOAD_ORDER = [
  'dm-shared.js',
  'dm-storage.js',
  'dm-index.js',
  'dm-book-ops.js',
  'dm-download.js',
  'dm-update.js',
  'dm-api.js',
  'dm-pack-download.js'
];
for (const f of LOAD_ORDER) {
  const p = join(DM_DIR, f);
  vm.runInThisContext(readFileSync(p, 'utf-8'), { filename: p, displayErrors: true });
}

const DM = win.DataManager;
assert.ok(DM, 'dm-*.js 必须暴露 win.DataManager');

// ── 辅助 ────────────────────────────────────────────────────────────────

/** 等待 bk:content-index-rebuilt 事件（超时保护） */
function waitForRebuilt(timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('等待 bk:content-index-rebuilt 事件超时'));
    }, timeoutMs || 3000);
    win.addEventListener('bk:content-index-rebuilt', function (ev) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ev && ev.detail ? ev.detail : {});
    });
  });
}

/** 构造覆盖全部块类型的章节 */
function makeFullChapter() {
  return {
    number: 1,
    title: '第一章 标题',
    content: [
      { type: 'paragraph', text: '正文段落甲乙丙' },
      { type: 'heading', text: '小节标题子丑寅', level: 3 },
      { type: 'quote', text: '引用内容卯辰巳' },
      // ★ 修复主目标：list 无 text，items 为纯文本数组
      { type: 'list', items: ['列表条目一扩展知识面', '', '列表条目三提升思维能力'], itemHtmls: ['', '<strong>列表条目二加粗</strong>兜底', ''], attrs: { ordered: false } },
      // table 无 text：rows[].cells[].text
      { type: 'table', rows: [
        { header: true, cells: [{ text: '表头甲' }, { text: '', html: '<b>表头乙兜底</b>' }] },
        { cells: [{ text: '表格单元格午未申' }] }
      ] },
      // footnotes_section 新格式：footnoteRefs[].text / html 兜底
      { type: 'footnotes_section', footnoteRefs: [
        { text: '脚注一酉戌亥', attrs: { id: 'fn1' } },
        { html: '<i>脚注二兜底文本</i>', attrs: { id: 'fn2' } }
      ] },
      // footnotes_section 旧格式：纯 html
      { type: 'footnotes_section', html: '<div><span>旧格式脚注区文本</span></div>' },
      // math 仅 html
      { type: 'math', html: '<span class="katex">公式可见文本</span>' },
      // image：attrs.alt 作为图题
      { type: 'image', src: 'x.png', attrs: { alt: '图片题注' } },
      // 无文本类型：不应产出任何内容
      { type: 'separator' },
      { type: 'linebreak' }
    ],
    footnotes: [
      { id: 1, text: '顶层脚注文本' }
    ]
  };
}

// ── 测试 ────────────────────────────────────────────────────────────────

describe('buildContentIndex 全类型文本提取（_chapterText）', () => {

  test('字符串 content 原样提取', async () => {
    await DM.buildContentIndex({
      id: 't-str', title: 'T', series: 's',
      chapters: [{ number: 1, title: 'a', content: '纯文本正文内容' }]
    });
    const map = DM.getContentIndexMap();
    assert.equal(map['t-str'].chapters[0].c, '纯文本正文内容');
  });

  test('text 块（paragraph/heading/quote）全部收集', async () => {
    await DM.buildContentIndex({
      id: 't-text', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-text'].chapters[0].c;
    assert.ok(c.indexOf('正文段落甲乙丙') !== -1, 'paragraph text');
    assert.ok(c.indexOf('小节标题子丑寅') !== -1, 'heading text');
    assert.ok(c.indexOf('引用内容卯辰巳') !== -1, 'quote text');
  });

  test('★ list 块：items 全部收集（旧版丢失，用户报告的正文搜不到根因）', async () => {
    await DM.buildContentIndex({
      id: 't-list', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-list'].chapters[0].c;
    assert.ok(c.indexOf('列表条目一扩展知识面') !== -1, 'list items[0]');
    assert.ok(c.indexOf('列表条目三提升思维能力') !== -1, 'list items[2]');
  });

  test('list 块：items 为空时用 itemHtmls 剥标签兜底', async () => {
    await DM.buildContentIndex({
      id: 't-list2', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-list2'].chapters[0].c;
    // 标签剥离在边界引入空白（与块间分隔一致）：分段验证文本均已收集
    assert.ok(c.indexOf('列表条目二加粗') !== -1, 'itemHtmls strip 兜底（标签已剥离）');
    assert.ok(c.indexOf('兜底') !== -1, 'itemHtmls strip 兜底（后半段）');
  });

  test('table 块：rows[].cells[].text 与 html 兜底全收集', async () => {
    await DM.buildContentIndex({
      id: 't-table', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-table'].chapters[0].c;
    assert.ok(c.indexOf('表头甲') !== -1, 'header cell text');
    assert.ok(c.indexOf('表头乙兜底') !== -1, 'cell html strip 兜底');
    assert.ok(c.indexOf('表格单元格午未申') !== -1, 'body cell text');
  });

  test('footnotes_section：footnoteRefs text / html 兜底 / 旧格式 html 全收集', async () => {
    await DM.buildContentIndex({
      id: 't-fns', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-fns'].chapters[0].c;
    assert.ok(c.indexOf('脚注一酉戌亥') !== -1, 'footnoteRefs[].text');
    assert.ok(c.indexOf('脚注二兜底文本') !== -1, 'footnoteRefs[].html strip');
    assert.ok(c.indexOf('旧格式脚注区文本') !== -1, '旧格式 html strip');
  });

  test('math 仅 html：剥标签兜底可搜', async () => {
    await DM.buildContentIndex({
      id: 't-math', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-math'].chapters[0].c;
    assert.ok(c.indexOf('公式可见文本') !== -1, 'math html strip');
  });

  test('image attrs.alt 作为图题可搜；顶层 footnotes[].text 收集', async () => {
    await DM.buildContentIndex({
      id: 't-misc', title: 'T', series: 's',
      chapters: [makeFullChapter()]
    });
    const c = DM.getContentIndexMap()['t-misc'].chapters[0].c;
    assert.ok(c.indexOf('图片题注') !== -1, 'image alt');
    assert.ok(c.indexOf('顶层脚注文本') !== -1, 'chapter.footnotes[].text');
  });

  test('separator/linebreak 无文本：不产出、不报错', async () => {
    await DM.buildContentIndex({
      id: 't-empty', title: 'T', series: 's',
      chapters: [{ number: 1, content: [{ type: 'separator' }, { type: 'linebreak' }, null, '非对象项'] }]
    });
    const c = DM.getContentIndexMap()['t-empty'].chapters[0].c;
    assert.equal(c, '', '无文本块不产出任何内容');
  });

  test('content 非字符串非数组：返回空串不抛错', async () => {
    await DM.buildContentIndex({
      id: 't-badcontent', title: 'T', series: 's',
      chapters: [{ number: 1, content: { weird: true } }, { number: 2 }]
    });
    const chs = DM.getContentIndexMap()['t-badcontent'].chapters;
    assert.equal(chs[0].c, '');
    assert.equal(chs[1].c, '');
  });

  test('★ entry 带 v:2 版本标记', async () => {
    await DM.buildContentIndex({
      id: 't-ver', title: 'T', series: 's',
      chapters: [{ number: 1, content: 'x' }]
    });
    assert.equal(DM.getContentIndexMap()['t-ver'].v, 2);
  });
});

describe('loadContentIndexes 旧版索引后台重建', () => {

  test('旧 entry（无 v）重建为 v2 且补全 list 文本；新版 entry 不动；孤儿清理；派发事件', async () => {
    // 通过真实 store 精确控制预置数据：重建 win.DataManager 实例
    const store2 = makeFakeStore();
    global.localforage = { createInstance: () => store2 };

    // 重新加载全部片段到新的全局环境：直接新建一个 JSDOM 并重新 run
    const dom2 = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      url: 'http://localhost/', pretendToBeVisual: true
    });
    const prevWin = win;
    global.window = dom2.window;
    global.document = dom2.window.document;
    global.win = dom2.window;
    global.CustomEvent = dom2.window.CustomEvent;
    for (const f of LOAD_ORDER) {
      const p = join(DM_DIR, f);
      vm.runInThisContext(readFileSync(p, 'utf-8'), { filename: p, displayErrors: true });
    }
    const DM2 = dom2.window.DataManager;
    assert.ok(DM2, '重建实例必须暴露');

    // 预置 store 数据：
    //   b-old  = 旧版 entry（无 v）+ 本地正文含 list           → 应重建
    //   b-new  = 新版 entry（v:2）                              → 不应重建
    //   b-orph = 旧版 entry（无 v）但 zl_book 不存在（孤儿）     → 应清理
    store2.map.set('zl_ci_ids', ['b-old', 'b-new', 'b-orph']);
    store2.map.set('zl_ci:b-old', {
      id: 'b-old', title: '旧书', series: 's',
      chapters: [{ n: 1, t: '篇题', c: '旧版算法只收集了段落文本' }] // 无 v → 旧版
    });
    store2.map.set('zl_ci:b-new', {
      id: 'b-new', title: '新书', series: 's', v: 2,
      chapters: [{ n: 1, t: '篇题', c: '新版内容' }]
    });
    store2.map.set('zl_ci:b-orph', {
      id: 'b-orph', title: '孤儿', series: 's',
      chapters: [{ n: 1, t: '篇题', c: '孤儿索引' }]
    });
    store2.map.set('zl_book:b-old', {
      id: 'b-old', title: '旧书', series: 's',
      chapters: [{
        number: 1, title: '篇题',
        content: [
          { type: 'paragraph', text: '旧版算法只收集了段落文本' },
          { type: 'list', items: ['重建后新增的列表内容'] }
        ],
        footnotes: []
      }]
    });
    // b-orph / b-new 无 zl_book

    const rebuiltPromise = waitForRebuilt(4000);
    await DM2.loadContentIndexes();

    // 重建是后台异步：等待完成事件
    const detail = await rebuiltPromise;

    const map = DM2.getContentIndexMap();

    // b-old：v2 + list 文本已补全
    assert.equal(map['b-old'].v, 2, '旧 entry 重建后 v=2');
    assert.ok(map['b-old'].chapters[0].c.indexOf('重建后新增的列表内容') !== -1,
      '重建后 list 正文可搜');
    assert.equal(store2.map.get('zl_ci:b-old').v, 2, '持久化 entry 同步为 v2');

    // b-new：保持不动
    assert.equal(map['b-new'].v, 2);
    assert.equal(map['b-new'].chapters[0].c, '新版内容', '新版 entry 不重建');

    // b-orph：孤儿清理（内存 + store）
    assert.ok(!map['b-orph'], '孤儿 entry 已从内存移除');
    assert.ok(!store2.map.has('zl_ci:b-orph'), '孤儿 entry 已从 store 移除');
    assert.deepEqual(store2.map.get('zl_ci_ids'), ['b-old', 'b-new'], 'ci_ids 列表同步清理');

    // 事件 detail：1 重建 + 1 清理
    assert.equal(detail.rebuilt, 1);
    assert.equal(detail.removed, 1);

    // 恢复全局环境（避免影响后续测试）
    global.window = prevWin.window ? prevWin : dom.window;
    global.document = dom.window.document;
    global.win = dom.window;
  });
});
