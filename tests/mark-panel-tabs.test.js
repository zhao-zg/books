'use strict';
/**
 * MarkPanel 页签重构回归测试（node:test + JSDOM）
 *
 * 被测目标：src/static/js/mark-panel/*（mark-panel / mark-list / mark-utils / epub-adapter）
 *
 * 2026-12-17 需求（用户提出）：
 *   1) 目录不显示每章字数，尽量显示每篇（章节）信息的全称；
 *   2) 新增「纲目」页签，目录页签不再内嵌纲目展开；
 *   3) 书签并入「标记」页签（合并列表 + 书签筛选），Tab 总数为 3：目录|纲目|标记。
 *
 * 本测试锁定的行为：
 *   A. Tab 栏 = 目录|纲目|标记（无独立书签 Tab）；
 *   B. 目录行无字数徽标/展开箭头，汇总行只有「N 章」，标题全称渲染；
 *   C. 纲目页签渲染当前章节 heading 列表，并按阅读位置高亮当前纲目；
 *   D. 标记页签合并书签+标记，按章节/时间排序，筛选栏含「书签」，页脚含统计+书签按钮；
 *   E. 旧入口 open('bookmark') 映射到标记 Tab 并预选书签筛选。
 */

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
  script.textContent = readFileSync(join(__dirname, '..', 'src', 'static', 'js', ...path), 'utf-8');
  win.document.body.appendChild(script);
}

/** 构造模块已加载、当前书 bookA 第 2 章的环境 */
function setupPanel(dom, opts) {
  const win = dom.window;
  win.__bkCurrentPath = 'bookA/2';
  win.BKRenderer = {
    _currentBookTitle: '测试书',
    _currentChapterTitle: (opts && opts.chapterTitle) || '第二章标题'
  };
  win.getReadingProgress = () => 2;
  win.loadBook = (opts && opts.loadBook) || (async () => ({
    title: '测试书',
    chapters: [
      { number: 1, title: '第一章' },
      { number: 2, title: '一个特别长的章节标题用来验证目录不再截断而是显示全称' }
    ]
  }));
  win.BKBookmark = {
    getAll: () => Promise.resolve([
      { id: 'bm1', title: '书签甲', bookId: 'bookA', chapterNum: 2, path: 'bookA/2', scrollY: 120, note: '', timestamp: 1000 },
      { id: 'bm2', title: '他书书签', bookId: 'bookB', chapterNum: 1, path: 'bookB/1', scrollY: 0, note: '', timestamp: 2000 }
    ]),
    addCurrent: () => Promise.resolve(),
    add: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    updateTitle: () => Promise.resolve(),
    updateNote: () => Promise.resolve(),
    goto: () => {}
  };
  win.BKStorage = {
    getAllPages: () => Promise.resolve([
      { key: '/bookA/2', highlights: [
        { id: 'hl1', text: '划线内容一', color: 'yellow', timestamp: 3000 },
        { id: 'hl2', text: '带批注的划线', color: null, note: '批注文本', timestamp: 4000 }
      ] }
    ])
  };
  load(win, ['mark-panel', 'mark-utils.js']);
  load(win, ['mark-panel', 'mark-list.js']);
  load(win, ['mark-panel', 'adapters', 'epub-adapter.js']);
  load(win, ['mark-panel', 'mark-panel.js']);
  return win;
}

// ═════════════════════════════════════════════════════════════════════════
// A + B：Tab 结构 & 目录去字数、显全称
// ═════════════════════════════════════════════════════════════════════════
test('Tab 栏为 目录|纲目|标记；目录无字数徽标与展开箭头，标题全称渲染', async () => {
  const dom = setup('<body></body>');
  const win = setupPanel(dom);

  win.BK.MarkPanel.open('toc');
  await new Promise(r => setTimeout(r, 30));

  // A：三个 Tab，无独立书签 Tab
  const btns = Array.from(win.document.querySelectorAll('.bk-mp-tab-btn'));
  assert.deepEqual(Array.from(btns, b => b.textContent), ['目录', '纲目', '标记'],
    'Tab 应为 目录|纲目|标记（书签并入标记）');

  // B：目录渲染
  const pane = win.document.getElementById('bk-mp-pane-toc');
  assert.equal(pane.querySelectorAll('.bk-mp-toc-count').length, 0, '不显示每章字数徽标');
  assert.equal(pane.querySelectorAll('.bk-mp-toc-toggle').length, 0, '目录不再内嵌纲目展开箭头');
  const summary = pane.querySelector('.bk-mp-toc-summary');
  assert.ok(summary, '汇总行存在');
  assert.equal(summary.textContent, '2 章', '汇总行只有章数，无字数');
  const titles = Array.from(pane.querySelectorAll('.bk-mp-toc-title'), t => t.textContent);
  assert.equal(titles[1], '一个特别长的章节标题用来验证目录不再截断而是显示全称',
    '章节标题应全称渲染，不做文本截断');

  win.BK.MarkPanel.close();
  dom.window.close();
});

// ═════════════════════════════════════════════════════════════════════════
// C：纲目页签
// ═════════════════════════════════════════════════════════════════════════
test('纲目页签展示当前章节纲目并按阅读位置高亮', async () => {
  const dom = setup(`
    <body>
      <div id="chapterContent">
        <h2 class="bk-heading">纲目一</h2>
        <h2 class="bk-heading">纲目二</h2>
      </div>
    </body>`);
  const win = setupPanel(dom, {
    chapterTitle: '第二章',
    loadBook: async () => ({
      title: '测试书',
      chapters: [{ number: 2, title: '第二章', content: [
        { type: 'heading', text: '纲目一', level: 2 },
        { type: 'paragraph', text: '正文' },
        { type: 'heading', text: '纲目二', level: 3 }
      ] }]
    })
  });
  const headings = win.document.querySelectorAll('.bk-heading');
  [-10, 200].forEach((top, i) => { headings[i].getBoundingClientRect = () => ({ top }); });

  win.BK.MarkPanel.open('outline');
  await new Promise(r => setTimeout(r, 30));

  const pane = win.document.getElementById('bk-mp-pane-outline');
  assert.equal(pane.querySelector('.bk-mp-outline-chapter').textContent, '第 2 章');
  assert.equal(pane.querySelector('.bk-mp-outline-title').textContent, '第二章');
  const items = Array.from(pane.querySelectorAll('.bk-mp-outline-text'), t => t.textContent);
  assert.deepEqual(items, ['纲目一', '纲目二'], '纲目来自当前章节数据');
  // 阅读位置在「纲目一」（其后标题已越过 96px 线）→ 高亮第一项
  assert.equal(pane.querySelectorAll('.bk-mp-outline-item')[0].classList.contains('is-current'), true);
  assert.equal(pane.querySelectorAll('.bk-mp-outline-item')[1].classList.contains('is-current'), false);

  // 章节顶部（尚未滚过任何标题）→ 高亮第一个纲目
  headings.forEach(h => { h.getBoundingClientRect = () => ({ top: 500 }); });
  win.BK.MarkPanel._highlightCurrentOutlineItem(pane);
  const items2 = pane.querySelectorAll('.bk-mp-outline-item');
  assert.equal(items2[0].classList.contains('is-current'), true, '章节顶部应高亮第一个纲目');
  assert.equal(items2[1].classList.contains('is-current'), false);

  win.BK.MarkPanel.close();
  dom.window.close();
});

// ═════════════════════════════════════════════════════════════════════════
// D + E：标记页签合并书签 & 旧入口映射
// ═════════════════════════════════════════════════════════════════════════
test('标记页签合并书签与标记，筛选含书签，页脚含统计与书签按钮', async () => {
  const dom = setup('<body></body>');
  const win = setupPanel(dom);

  win.BK.MarkPanel.open('mark');
  await new Promise(r => setTimeout(r, 30));

  const pane = win.document.getElementById('bk-mp-pane-mark');
  // 合并列表：bookA 的 1 条书签 + 2 条标记（他书书签被过滤）；章节升序→时间升序
  const titles = Array.from(pane.querySelectorAll('.bk-mp-item-title'), el => el.textContent);
  assert.deepEqual(titles, ['书签甲', '划线内容一', '带批注的划线'], '书签与标记合并且按阅读序排序');

  // 书签条目元信息含「书签」类型标签
  const bmItem = pane.querySelectorAll('.bk-mp-item')[0];
  assert.ok(bmItem.querySelector('.bk-mp-item-meta').textContent.indexOf('书签') >= 0,
    '书签条目应带「书签」类型标签');
  assert.ok(bmItem.querySelector('.bk-mp-item-meta').textContent.indexOf('第2章') >= 0,
    '书签条目应带章节副标题');

  // 筛选栏注入「书签」筛选
  const chips = Array.from(win.document.querySelectorAll('.bk-mp-filter-tag'), el => el.textContent);
  assert.ok(chips.some(c => c.indexOf('书签') >= 0), '筛选栏应含「书签」筛选');

  // 页脚：统计 + 当前页书签按钮（当前路径 bookA/2 已有书签 → 移除按钮）
  const footer = win.document.getElementById('bk-mp-footer');
  assert.ok(footer.textContent.indexOf('共 3 条') >= 0, '统计含总数');
  assert.ok(footer.textContent.indexOf('书签 1') >= 0, '统计含书签数');
  assert.ok(footer.textContent.indexOf('批注 1') >= 0, '统计含批注数');
  await new Promise(r => setTimeout(r, 20));
  assert.ok(footer.textContent.indexOf('移除当前页书签') >= 0, '页脚含添加/移除当前页书签按钮');

  // 书签筛选：仅显示书签条目
  win.BK.MarkPanel._activeFilter = 'bookmark';
  win.BK.MarkPanel._renderMarks();
  const filteredTitles = Array.from(win.document.querySelectorAll('#bk-mp-pane-mark .bk-mp-item-title'), el => el.textContent);
  assert.deepEqual(filteredTitles, ['书签甲'], '书签筛选只显示书签条目');

  // E：旧入口 open('bookmark') → 标记 Tab + 书签筛选（重载后列表仍按筛选渲染）
  win.BK.MarkPanel.close();
  win.BK.MarkPanel.open('bookmark');
  assert.equal(win.BK.MarkPanel._activeTab, 'mark', '旧入口 bookmark 应映射到 mark Tab');
  assert.equal(win.BK.MarkPanel._activeFilter, 'bookmark', '旧入口应预选书签筛选');
  await new Promise(r => setTimeout(r, 30));
  const reloadTitles = Array.from(win.document.querySelectorAll('#bk-mp-pane-mark .bk-mp-item-title'), el => el.textContent);
  assert.deepEqual(reloadTitles, ['书签甲'], '预选筛选后重载列表只渲染书签条目');

  win.BK.MarkPanel.close();
  dom.window.close();
});

// ═════════════════════════════════════════════════════════════════════════
// F：旧内容索引重建后，目录搜索结果自动刷新
// ═════════════════════════════════════════════════════════════════════════
test('旧内容索引重建完成后，目录搜索自动重查当前关键词', async () => {
  const dom = setup('<body></body>');
  const win = setupPanel(dom);

  win.BK.MarkPanel.open('toc');
  await new Promise(r => setTimeout(r, 30));

  let searchCalls = 0;
  win.BK.MarkPanel._adapter.toc.search = function () {
    searchCalls++;
    const title = searchCalls === 1 ? '旧索引结果' : '新索引补全结果';
    return Promise.resolve([{ num: 1, title: title, context: '命中片段' }]);
  };
  win.BK.MarkPanel._searchInput.value = '关键词';
  win.BK.MarkPanel._onTocSearch('关键词');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(searchCalls, 1);
  assert.ok(
    win.document.getElementById('bk-mp-pane-toc').textContent.indexOf('旧索引结果') >= 0
  );

  win.dispatchEvent(new win.CustomEvent('bk:content-index-rebuilt'));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(searchCalls, 2, '旧索引重建完成后应自动重查目录搜索');
  assert.ok(
    win.document.getElementById('bk-mp-pane-toc').textContent.indexOf('新索引补全结果') >= 0,
    '搜索结果应替换为重建索引后的结果'
  );

  win.BK.MarkPanel.close();
  dom.window.close();
});
