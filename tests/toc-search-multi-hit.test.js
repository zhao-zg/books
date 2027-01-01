'use strict';
/**
 * 目录全文搜索：同一章多处命中逐条返回（node:test + JSDOM）
 *
 * 被测目标：src/static/js/mark-panel/adapters/epub-adapter.js
 *   - toc.search 不再按章节去重，同一章内每个关键词出现位置各生成一条结果
 *   - 标题命中与正文命中可同时保留
 *   - 关键词仍为全词 AND 匹配
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const { JSDOM } = require('jsdom');

const ADAPTER_PATH = join(__dirname, '..', 'src', 'static', 'js',
  'mark-panel', 'adapters', 'epub-adapter.js');

function createEnv(options) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
    runScripts: 'dangerously'
  });
  const win = dom.window;
  win.__bkCurrentPath = 'bookA/1';
  win.BK = {};
  win.loadBook = async () => options.book;
  win.DataManager = {
    getContentIndexMap: () => options.indexMap,
    loadContentIndexes: async () => options.indexMap
  };

  const script = win.document.createElement('script');
  script.textContent = readFileSync(ADAPTER_PATH, 'utf-8');
  win.document.body.appendChild(script);

  return {
    win,
    search: (keyword) => win.BK.MarkPanelAdapters.EpubAdapter.toc.search(keyword),
    close: () => dom.window.close()
  };
}

function makeBook() {
  return {
    title: '测试书',
    chapters: [
      { number: 1, title: '第一章 开端' },
      { number: 2, title: '第二章 结局' },
      { number: 3, title: '第三章 其他' }
    ]
  };
}

function makeIndexMap() {
  return {
    bookA: {
      chapters: [
        { n: 1, t: '第一章 开端', c: '神爱世人，神爱世人，神也爱世人。' },
        { n: 2, t: '第二章 结局', c: '神爱世人。' },
        { n: 3, t: '第三章 其他', c: '这里只有神。' }
      ]
    }
  };
}

test('出处显示为第 2 条，目录、搜索和书签仍指向原路由章号', async (t) => {
  const chapters = [1, 3, 2, 4].map((number, i) => ({
    number, title: ['创造', '创造(出处)', '亚当', '亚当(出处)'][i]
  }));
  const indexMap = { bookA: { chapters: chapters.map(ch => ({
    n: ch.number, t: ch.title, c: ch.number === 3 ? '出处正文' : '其他'
  })) } };
  const env = createEnv({ book: { chapters }, indexMap });
  t.after(env.close);
  const { win } = env;
  const adapter = win.BK.MarkPanelAdapters.EpubAdapter;
  win.__bkCurrentPath = 'bookA/3';
  const items = await adapter.toc.getItems();
  assert.equal(items[1].num, 2);
  assert.equal(items[1].chapterNum, 3);
  assert.equal(items[1].isActive, true);
  const results = await env.search('出处');
  assert.deepEqual(Array.from(results, r => [r.num, r.chapterNum]), [[2, 3], [4, 4], [2, 3]]);
  let target;
  win.BKRouter = { navigate: path => { target = path; } };
  adapter.toc.navigate(items[2]);
  assert.equal(target, 'bookA/2');
  win.BKBookmark = { getAll: async () => [{ id: 'old', chapterNum: 2, bookId: 'bookA', path: 'bookA/2' }] };
  win.BKStats = { chapterPosition: (id, n) => chapters.findIndex(ch => ch.number === n) + 1 };
  const [bookmark] = await adapter.bookmark.getItems();
  assert.equal(bookmark.subtitle, '第3章');
  assert.equal(bookmark.path, 'bookA/2');
  assert.equal(bookmark.chapterNum, 2);
});

test('同一章的多次正文命中逐条返回，且命中位置可区分', async () => {
  const env = createEnv({ book: makeBook(), indexMap: makeIndexMap() });

  const results = await env.search('世人');

  // 第1章 3 处 + 第2章 1 处；第3章不含“世人”被 AND 条件排除
  assert.equal(results.length, 4);
  assert.deepEqual(Array.from(results, r => r.num), [1, 1, 1, 2]);
  assert.deepEqual(
    Array.from(results.filter(r => r.num === 1), r => r.hitPos),
    [2, 7, 13],
    '同一章内的各处命中应按正文位置逐条给出'
  );
  assert.equal(new Set(results.map(r => r.id)).size, results.length, '结果 id 必须唯一');
  assert.ok(results.every(r => r.hitTerm === '世人'));
  assert.ok(results.every(r => r.hitProbe));
  assert.ok(results.every(r => r.context.indexOf('世人') >= 0));

  env.close();
});

test('多关键词仍按 AND 过滤，但两个关键词的每次出现都逐条列出', async () => {
  const env = createEnv({ book: makeBook(), indexMap: makeIndexMap() });

  const results = await env.search('神 世人');

  // 第1章：神×3 + 世人×3；第2章：神×1 + 世人×1；第3章缺少“世人”被排除
  assert.equal(results.length, 8);
  assert.ok(results.every(r => r.num !== 3));
  assert.equal(results.filter(r => r.hitTerm === '神').length, 4);
  assert.equal(results.filter(r => r.hitTerm === '世人').length, 4);
  assert.ok(results.some(r => r.num === 2 && r.hitTerm === '神'));
  assert.ok(results.some(r => r.num === 2 && r.hitTerm === '世人'));

  env.close();
});

test('标题命中的章节仍会列出该章全部正文命中', async () => {
  const book = makeBook();
  book.chapters[0].title = '第一章 神的故事';
  const indexMap = makeIndexMap();
  indexMap.bookA.chapters[0].t = '第一章 神的故事';
  indexMap.bookA.chapters[0].c = '神爱世人。';
  indexMap.bookA.chapters[1].t = '第二章 结局';
  indexMap.bookA.chapters[1].c = '没有目标词。';
  indexMap.bookA.chapters[2].t = '第三章 其他';
  indexMap.bookA.chapters[2].c = '没有目标词。';

  const env = createEnv({ book, indexMap });
  const results = await env.search('神');

  const chapter1 = results.filter(r => r.num === 1);
  assert.equal(chapter1.length, 2, '第1章应同时保留标题命中和正文命中');
  assert.equal(chapter1[0].context, '', '标题命中排在前且没有正文片段');
  assert.ok(chapter1[1].context.indexOf('神') >= 0, '正文命中带上下文片段');
  assert.equal(chapter1[0].id !== chapter1[1].id, true, '标题/正文命中的 id 不应冲突');

  env.close();
});
