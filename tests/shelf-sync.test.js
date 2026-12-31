'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

function device(t) {
    const dom = new JSDOM('', { url: 'https://localhost/', runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const win = dom.window;
    win.win = win;
    const load = file => vm.runInContext(readFileSync(join(__dirname, '../src/static/js', file + '.js'), 'utf8'), dom.getInternalVMContext());
    load('shelf');
    return { win, shelf: win.BKShelf, load };
}

test('两端分别修改书架字段，清除后重放旧记录不复活', t => {
    const a = device(t).shelf, b = device(t).shelf;
    a.add('x', { note: '旧笔记', rating: 3 });
    a.setPinned('x', true);
    a.setFavorite('x', true);
    a.markRead('x');
    const old = a.get('x');
    b.mergeSynced('y', old);
    b.updateNote('y', '新笔记');
    b.setPinned('y', false);
    b.unmarkRead('y');
    a.setFavorite('x', false);
    a.updateRating('x', 5);
    a.mergeSynced('x', b.get('y'));
    b.mergeSynced('y', a.get('x'));
    for (const [shelf, id] of [[a, 'x'], [b, 'y']]) {
        shelf.mergeSynced(id, old);
        assert.equal(shelf.get(id).note, '新笔记');
        assert.equal(shelf.get(id).rating, 5);
        assert.equal(shelf.isRead(id) || shelf.isPinned(id) || shelf.isFavorite(id), false);
        assert.equal(shelf.get(id).completedAt, null);
    }
    b.removeNote('y');
    b.updateRating('y', null);
    a.mergeSynced('x', b.get('y'));
    a.mergeSynced('x', { note: '旧版无时间戳', rating: 4, finished: true, favorite: true });
    assert.equal(a.get('x').note, null);
    assert.equal(a.get('x').rating, null);
    assert.equal(a.isRead('x') || a.isFavorite('x'), false);
});

test('同毫秒编辑和清除优先清除，旧包只补缺，重复合并不广播', t => {
    const { win, shelf } = device(t);
    shelf.mergeSynced('x', { note: '本机' });
    shelf.mergeSynced('x', { note: '无版本', rating: 2 });
    assert.equal(shelf.get('x').note, '本机');
    assert.equal(shelf.get('x').rating, 2);
    shelf.mergeSynced('x', { note: '甲', noteUpdatedAt: 12 });
    shelf.mergeSynced('x', { note: null, noteUpdatedAt: 12 });
    win.addEventListener('bk-shelf-changed', () => { win.changed = true; });
    shelf.mergeSynced('x', { note: '乙', noteUpdatedAt: 12 });
    shelf.mergeSynced('x', shelf.get('x'));
    assert.equal(win.changed, undefined);
    assert.equal(shelf.get('x').note, null);
});

test('移出后不复活，字段损坏和落盘失败显式报错', async t => {
    const { win, shelf } = device(t);
    await shelf.purgeBook('x');
    shelf.mergeSynced('x', { note: '远端' });
    assert.equal(shelf.get('x'), null);
    for (const row of [{ note: {} }, { rating: 99 }, { finished: 'false' }, { pinnedUpdatedAt: -1 }, { completedAt: {} }]) {
        assert.throws(() => shelf.mergeSynced('y', row));
    }
    assert.equal(shelf.get('y'), null);
    win.Storage.prototype.setItem = () => { throw new Error('空间不足'); };
    assert.throws(() => shelf.mergeSynced('y', { note: '新' }), /空间不足/);
});

test('同步明确撤销已读后，书架渲染不因旧进度再次完成', t => {
    const { win, shelf, load } = device(t);
    load('renderer/renderer-progress');
    win._findBookById = () => ({ chapter_count: 1 });
    win.localStorage.setItem('bk_progress:x', '1');
    win._checkBookCompletion('x');
    assert.equal(shelf.isRead('x'), true);
    shelf.mergeSynced('x', { finished: false, finishedUpdatedAt: shelf.get('x').finishedUpdatedAt + 1 });
    win._checkBookCompletion('x');
    assert.equal(shelf.isRead('x'), false);
    shelf.markRead('x');
    assert.equal(shelf.isRead('x'), true);
});

test('慢时钟设备切章后继续推进已同步的阅读版本', t => {
    const { win, load } = device(t);
    load('sync/sync-data-collect');
    load('renderer/renderer-progress');
    win.Date.now = () => 1000;
    win.localStorage.setItem('bk_lastread_ts:x', '2000');
    win.saveReadingProgress('x', 3);
    assert.equal(win.getReadingProgress('x'), 3);
    assert.equal(win.localStorage.getItem('bk_lastread_ts:x'), '2001');
});
