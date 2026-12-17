'use strict';
/**
 * shelf.js purged 门禁回归测试（node:test + JSDOM）
 *
 * 被测目标：src/static/js/shelf.js（window.BKShelf）
 *
 * 背景（2026-12-17 用户报告 bug）：
 *   测试2 系列《阅读的艺术》（bundle-测试2__阅读的艺术，单章书）加到书架后移除不了。
 *
 * 根因链（浏览器实测捕获）：
 *   1) 打开书 → BKShelf.add 入架；阅读写下 bk_progress:<id>（旧进度兼容口径：
 *      chNum <= bk_progress 视为该章已读）。
 *   2) 书架页「移除」→ BKShelf.purgeBook：
 *      · remove() 先删 bk_shelf:<id> 记录并同步广播 'bk-shelf-changed'；
 *      · 书架页就地重渲染 → _renderShelfList() → _syncAllBookCompletion()
 *        → _checkBookCompletion() → markRead(bookId)；
 *      · markRead 的「记录不存在则创建（收藏+已读）」分支把记录原样写回
 *        —— addedAtTs 更新、finished:true，书原地复活，移除形同失效；
 *      · purged 标记（只挡 add）在异步 isImportedBook 校验后才写入，来不及拦截。
 *
 * 修复策略（本测试锁定）：
 *   A. purgeBook 在 remove() 前同步写入 purged 标记（关闭同步复活窗口）；
 *   B. markRead / setPinned / setFavorite 的「记录不存在则创建」分支均受
 *      purged 门禁——已移出的书不得经任何隐式入架路径复活；
 *   C. clearPurgedFlag（重新下载/缓存书时调用）后 add/markRead 恢复正常。
 */

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// ── 构造 JSDOM 环境 ─────────────────────────────────────────────────────
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
});
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;
global.localStorage = dom.window.localStorage;
global.CustomEvent = dom.window.CustomEvent;

const shelfSrc = join(__dirname, '..', 'src', 'static', 'js', 'shelf.js');
vm.runInThisContext(readFileSync(shelfSrc, 'utf-8'), { filename: shelfSrc, displayErrors: true });

const BK = win.BKShelf;
assert.ok(BK, 'BKShelf 命名空间必须存在');

const ID = 'bundle-测试2__阅读的艺术';   // 复现用的真实 bookId（中文系列+双下划线）

beforeEach(() => localStorage.clear());

// ═════════════════════════════════════════════════════════════════════════
// 修复 A：purgeBook 同步前置 purged 标记
// ═════════════════════════════════════════════════════════════════════════
describe('purgeBook：purged 标记在移除记录前同步写入', () => {
  test('remove 广播触发同步回调时（模拟书架就地重渲染时序），标记已生效', () => {
    // 模拟书架页：监听 bk-shelf-changed，收到 remove 后立刻读 purged 标记
    let purgedSeenInRemoveCallback = null;
    win.addEventListener('bk-shelf-changed', function (e) {
      if (e.detail && e.detail.action === 'remove' && e.detail.bookId === ID) {
        purgedSeenInRemoveCallback = localStorage.getItem('bk_purged:' + ID);
      }
    });
    BK.add(ID);
    assert.ok(BK.get(ID), '前置：书已在架');

    BK.purgeBook(ID);   // 书城书分支：remove() 同步广播

    assert.equal(purgedSeenInRemoveCallback, '1',
      'remove 事件回调（同步重渲染窗口）时 purged 标记必须已写入——否则 markRead 复活无法拦截');
    assert.equal(BK.get(ID), null, '移除后书架记录不存在');
  });

  test('purgeBook 返回 Promise 且书城书分支不清阅读进度（保留续读数据）', async () => {
    BK.add(ID);
    localStorage.setItem('bk_progress:' + ID, '1');
    await BK.purgeBook(ID);
    assert.equal(BK.get(ID), null, '移除后无记录');
    assert.equal(localStorage.getItem('bk_progress:' + ID), '1',
      '书城书仅移出书架，保留本地缓存/进度（可随时重新加入续读）');
    assert.equal(localStorage.getItem('bk_purged:' + ID), '1', 'purged 标记已置');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// 修复 B：markRead / setPinned / setFavorite 的 purged 门禁（核心复活路径）
// ═════════════════════════════════════════════════════════════════════════
describe('markRead：purged 期间不得经「记录不存在则创建」复活', () => {
  test('复现原 bug 场景：单章书读完进度 + 移出后完成度同步调用 markRead → 不得复活', async () => {
    // 打开书入架（书城点击自动入架）
    BK.add(ID);
    // 阅读后留下的旧进度口径：bk_progress=1 → _isChapterReadByScroll(ch1)=true
    localStorage.setItem('bk_progress:' + ID, '1');

    // 移出书架（书城书分支）
    await BK.purgeBook(ID);
    assert.equal(BK.get(ID), null, '移除后记录已删');

    // 书架重渲染的完成度同步（renderer-progress.js _checkBookCompletion 的调用）
    BK.markRead(ID);
    assert.equal(BK.get(ID), null,
      '已 purged 的书不得经 markRead 复活——书架渲染期完成度同步不得把书写回');
    assert.equal(BK.isRead(ID), false, '复活记录不存在，isRead 为 false');
    assert.deepEqual(BK.all(), [], '书架列表为空');
  });

  test('在架（未 purged）的书 markRead 正常生效', () => {
    BK.add(ID);
    BK.markRead(ID);
    const rec = BK.get(ID);
    assert.equal(rec.finished, true, '在架书标记已读生效');
    assert.ok(rec.completedAt, '写入读完日期');
    assert.equal(BK.isRead(ID), true);
  });

  test('未在架且未 purged 的书 markRead 仍创建记录（既有语义保留）', () => {
    BK.markRead('some-book-not-purged');
    const rec = BK.get('some-book-not-purged');
    assert.ok(rec, '未 purged 的书保持原语义：markRead 创建（收藏+已读）记录');
    assert.equal(rec.finished, true);
  });
});

describe('setPinned / setFavorite：purged 期间不得隐式入架', () => {
  test('setPinned 不复活已移出的书', async () => {
    BK.add(ID);
    await BK.purgeBook(ID);
    BK.setPinned(ID, true);
    assert.equal(BK.get(ID), null, '置顶不得复活已移出的书');
    assert.equal(BK.isPinned(ID), false);
  });

  test('setFavorite 不复活已移出的书', async () => {
    BK.add(ID);
    await BK.purgeBook(ID);
    BK.setFavorite(ID, true);
    assert.equal(BK.get(ID), null, '收藏不得复活已移出的书');
    assert.equal(BK.isFavorite(ID), false);
  });

  test('在架的书 setPinned / setFavorite 正常', () => {
    BK.add(ID);
    BK.setPinned(ID, true);
    BK.setFavorite(ID, true);
    assert.equal(BK.isPinned(ID), true);
    assert.equal(BK.isFavorite(ID), true);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// 修复 C：clearPurgedFlag 后恢复正常入架（重新下载/缓存路径）
// ═════════════════════════════════════════════════════════════════════════
describe('clearPurgedFlag：清除标记后 add / markRead 恢复', () => {
  test('add 门禁随标记清除而解除', async () => {
    BK.add(ID);
    await BK.purgeBook(ID);

    BK.add(ID);                       // purged 期间书城点开 → 不入架
    assert.equal(BK.get(ID), null, 'purged 期间 add 被门禁拦截');

    BK.clearPurgedFlag(ID);           // 重新下载/缓存时清除标记
    BK.add(ID);
    assert.ok(BK.get(ID), '清除标记后 add 正常入架');
  });

  test('markRead 门禁随标记清除而解除', async () => {
    BK.add(ID);
    await BK.purgeBook(ID);
    BK.clearPurgedFlag(ID);
    BK.markRead(ID);
    assert.ok(BK.get(ID), '清除标记后 markRead 可创建（收藏+已读）记录');
    assert.equal(BK.isRead(ID), true);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// 端到端时序回放：purge → 同步 remove 事件 → 完成度同步 markRead → 书不复活
// ═════════════════════════════════════════════════════════════════════════
describe('端到端：书架渲染期完成度同步的全链路（复现原始 bug 时序）', () => {
  test('purge 触发重渲染回调内做完成度同步，书不复活', () => {
    BK.add(ID);
    localStorage.setItem('bk_progress:' + ID, '1');

    // 复刻书架页监听：remove 事件 → 就地重渲染 → _syncAllBookCompletion → markRead
    win.addEventListener('bk-shelf-changed', function (e) {
      if (e.detail && e.detail.action === 'remove' && e.detail.bookId === ID) {
        // _checkBookCompletion 内部：isRead=false + 全部章节已读（bk_progress 兼容口径）
        // → 调 markRead —— 原版 bug 在这里把书写回书架
        if (BK.markRead) BK.markRead(ID);
      }
    });

    BK.purgeBook(ID);
    assert.equal(BK.get(ID), null, '全链路回放：移除后书未复活');
    assert.equal(BK.all().length, 0, '书架列表为空');
  });
});
