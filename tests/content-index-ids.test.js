'use strict';
/**
 * 内容索引 zl_ci_ids 并发登记 + 自愈 + 搜索就绪判断 回归测试（node:test + JSDOM）
 *
 * 背景（用户反馈「数据管理 全部下载后，搜索不能对内容进行搜索」）：
 *   1) buildContentIndex 原先每次读-改-写 zl_ci_ids，ZIP 解压 5 路 / 逐本 3 路
 *      并发下载时互相覆盖，zl_ci_ids 最终只剩极少数书籍 ID；重启后
 *      loadContentIndexes 只按 zl_ci_ids 加载 → 绝大多数已下载书正文搜不到。
 *   2) 已受影响的本地数据（zl_ci:* 条目仍在、ID 列表丢失）需要加载时自愈。
 *   3) search.js 把空对象 {} 当作「内容索引已就绪」，加载期间搜索会拿空 map
 *      直接返回「未找到相关内容」。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
});
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;
global.CustomEvent = dom.window.CustomEvent;

// 与真实 IndexedDB 一致：读写均异步（setTimeout 模拟事务延迟，放大并发交错）
function makeFakeStore() {
  const map = new Map();
  const later = (v) => new Promise((r) => setTimeout(() => r(v), 1));
  return {
    map,
    getItem: (k) => later(map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, v); return later(undefined); },
    removeItem: (k) => { map.delete(k); return later(undefined); },
    keys: () => later(Array.from(map.keys()))
  };
}
const fakeStore = makeFakeStore();
global.localforage = { createInstance: function () { return fakeStore; } };

const DM_DIR = join(__dirname, '..', 'src', 'static', 'js', 'data-manager');
const LOAD_ORDER = [
  'dm-shared.js', 'dm-storage.js', 'dm-index.js', 'dm-book-ops.js',
  'dm-download.js', 'dm-update.js', 'dm-api.js', 'dm-pack-download.js'
];
function loadDm() {
  for (const f of LOAD_ORDER) {
    const p = join(DM_DIR, f);
    vm.runInThisContext(readFileSync(p, 'utf-8'), { filename: p });
  }
  return win.DataManager;
}
function resetEnv() {
  fakeStore.map.clear();
  return loadDm();
}
function makeBook(id) {
  return {
    id,
    title: '书-' + id,
    series: 's1',
    chapters: [{ number: 1, title: '第一章', content: '正文关键词' + id }]
  };
}

test('并发 buildContentIndex（5 本同时）不再丢失 zl_ci_ids，重启后仍全部载入', async () => {
  const DM = resetEnv();
  const ids = ['ci-a', 'ci-b', 'ci-c', 'ci-d', 'ci-e'];
  await Promise.all(ids.map((id) => DM.buildContentIndex(makeBook(id))));

  const stored = Array.from(fakeStore.map.get('zl_ci_ids') || []).slice().sort();
  assert.deepEqual(stored, ids.slice().sort(), 'zl_ci_ids 必须登记全部 5 本');

  // 模拟重启（重新加载模块清空内存态）后全文搜索加载
  const DM2 = loadDm();
  const map = await DM2.loadContentIndexes();
  assert.equal(Object.keys(map).length, 5, '重启后应载入全部 5 本内容索引');
  for (const id of ids) {
    assert.ok(map[id], '缺少内容索引: ' + id);
    assert.ok(map[id].chapters[0].c.indexOf('正文关键词' + id) !== -1);
  }
});

test('loadContentIndexes 自愈：zl_ci:* 已持久化但 zl_ci_ids 漏登记（历史受损数据）', async () => {
  fakeStore.map.clear();
  const ids = ['ci-a', 'ci-b', 'ci-c', 'ci-d', 'ci-e'];
  for (const id of ids) {
    fakeStore.map.set('zl_ci:' + id, {
      id, title: '书-' + id, series: 's1', v: 2,
      chapters: [{ n: 1, t: '第一章', c: '正文关键词' + id }]
    });
  }
  // 旧版并发竞态后的残留状态：只登记了最后一本
  fakeStore.map.set('zl_ci_ids', ['ci-e']);

  const DM = loadDm();
  const map = await DM.loadContentIndexes();
  assert.equal(Object.keys(map).length, 5, '应找回全部 5 本已持久化的内容索引');

  const repaired = Array.from(fakeStore.map.get('zl_ci_ids') || []).slice().sort();
  assert.deepEqual(repaired, ids.slice().sort(), '应补写 zl_ci_ids 自愈');

  // 自愈后再次重启也能直接载入 5 本
  const DM2 = loadDm();
  const map2 = await DM2.loadContentIndexes();
  assert.equal(Object.keys(map2).length, 5);
});

test('removeContentIndex 与 buildContentIndex 并发时 ID 登记正确', async () => {
  const DM = resetEnv();
  await Promise.all(['ci-x', 'ci-y', 'ci-z'].map((id) => DM.buildContentIndex(makeBook(id))));
  await Promise.all([DM.removeContentIndex('ci-y'), DM.buildContentIndex(makeBook('ci-w'))]);

  const stored = Array.from(fakeStore.map.get('zl_ci_ids') || []).slice().sort();
  assert.deepEqual(stored, ['ci-w', 'ci-x', 'ci-z']);
  assert.equal(fakeStore.map.has('zl_ci:ci-y'), false, 'zl_ci:ci-y 应被移除');
});

test('search.js：内容索引为空对象 {} 时走加载流程，加载完成后给出正文结果', async () => {
  resetEnv();
  let ciMap = {}; // 模拟 loadContentIndexes 进行中/上次为空留下的 {}
  const loadedMap = {
    'bk-1': {
      id: 'bk-1', title: '书一', series: 's1', v: 2,
      chapters: [{ n: 3, t: '第一章', c: '这里有独特关键词甲乙丙出现在正文' }]
    }
  };
  let loadCalls = 0;
  win.DataManager = {
    getCachedIndex: function () { return { books: [], series: [] }; },
    getContentIndexMap: function () { return ciMap; },
    loadContentIndexes: function () {
      loadCalls++;
      return new Promise(function (resolve) {
        setTimeout(function () { ciMap = loadedMap; resolve(loadedMap); }, 5);
      });
    }
  };

  const searchPath = join(__dirname, '..', 'src', 'static', 'js', 'search.js');
  vm.runInThisContext(readFileSync(searchPath, 'utf-8'), { filename: searchPath });
  const search = win.BKSearch;
  const el = win.document.createElement('div');
  win.document.body.appendChild(el);
  search._resultsEl = el;
  search._countEl = null;
  search._scope = 'all';

  search._doSearch('甲乙丙');
  assert.equal(loadCalls, 1, '{} 不应被当作已就绪，必须触发 loadContentIndexes');

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(search._allResults.length, 1, '加载完成后应产出 1 条正文结果');
  assert.equal(search._allResults[0].type, 'content');
  assert.equal(search._allResults[0].bookId, 'bk-1');
  assert.ok(el.textContent.indexOf('甲乙丙') !== -1, '结果应渲染匹配上下文');
});
