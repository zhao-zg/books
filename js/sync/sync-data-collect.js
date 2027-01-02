/**
 * sync-data-collect.js — 单书 localStorage 数据与显式删除记录。
 * v4 的 pdfBookmarks / pdfHighlights 保持 JSON 字符串，兼容旧包。
 */
(function (win) {
    'use strict';

    var DELETED_PREFIX = 'bk_sync_deleted:';
    var TYPES = ['bookmarks', 'highlights', 'pdfBookmarks', 'pdfHighlights'];

    // 打开书时的自动滚动和 PDF 首次可见页探测也会触发位置保存，不能当作新的阅读。
    // 只对最近在该阅读路由上操作过的用户推进时间；给惯性滚动和防抖留出时间。
    var inputBook = null, inputAt = 0;
    function noteReadingInput() {
        var hash = win.location.hash;
        var match = /^#\/?([^/]+)\/\d+$/.exec(hash);
        if (!match) return;
        try { inputBook = decodeURIComponent(match[1]); } catch (e) { return; }
        inputAt = Date.now();
    }

    function resetReadingInput(bookId) {
        if (inputBook === bookId) inputBook = null;
    }

    // 改动必须晚于已读到的版本，即使设备时间落后或同一毫秒内操作多次。
    function nextChangeTime(row) {
        return Math.max(Date.now(), (Number(row && row.timestamp) || 0) + 1,
            (Number(row && row.updatedAt) || 0) + 1);
    }

    if (win.document && win.document.addEventListener) {
        ['wheel', 'touchmove', 'pointerdown', 'keydown', 'click'].forEach(function (type) {
            win.document.addEventListener(type, noteReadingInput, { capture: true, passive: true });
        });
    }

    function saveReadingPosition(bookId, key, value, scrolled) {
        var previous = win.localStorage.getItem(key);
        if (previous === value) return true;
        // 离开页面时的强制保存不能仅因点击了返回按钮，就覆盖同步刚导入的位置。
        var moved = scrolled !== false && inputBook === bookId && Date.now() - inputAt < 2500;
        if (previous !== null && !moved) return false;
        win.localStorage.setItem(key, value);
        if (moved) {
            var clock = 'bk_lastread_ts:' + bookId;
            win.localStorage.setItem(clock, String(nextChangeTime({ timestamp: win.localStorage.getItem(clock) })));
        }
        return true;
    }

    function _entries(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('删除记录格式错误');
        return Object.keys(obj);
    }

    function _mergeTimes(target, source) {
        _entries(source).forEach(function (id) {
            var ts = source[id];
            if (!id || !Number.isSafeInteger(ts) || ts <= 0) throw new Error('删除记录时间错误');
            target[id] = Math.max(target[id] || 0, ts);
        });
    }

    // 高亮 ID 只在同一页内比较，键用章号而非包含设备本地书 ID 的整条路径。
    function validateTombstones(incoming, previous) {
        var result = Object.create(null);
        [previous || {}, incoming === undefined ? {} : incoming].forEach(function (data) {
            _entries(data).forEach(function (type) {
                if (TYPES.indexOf(type) < 0) return;
                var group = result[type] || (result[type] = Object.create(null));
                if (type !== 'highlights') return _mergeTimes(group, data[type]);
                _entries(data[type]).forEach(function (chapter) {
                    if (!chapter || chapter.indexOf('/') >= 0) throw new Error('划线删除记录章节错误');
                    _mergeTimes(group[chapter] || (group[chapter] = Object.create(null)), data[type][chapter]);
                });
            });
        });
        return result;
    }

    function mergeTombstones(bookId, incoming) {
        var raw = win.localStorage.getItem(DELETED_PREFIX + bookId);
        var result = validateTombstones(incoming, raw ? JSON.parse(raw) : null);
        if (incoming !== undefined && Object.keys(result).length) {
            win.localStorage.setItem(DELETED_PREFIX + bookId, JSON.stringify(result));
        }
        return result;
    }

    // 只记录用户明确且已落盘的删除，不能用数组差集推断（旧版截断、按书打包等）。
    function recordDeletion(bookId, type, id, previous, chapter) {
        if (!bookId || !id || TYPES.indexOf(type) < 0) return;
        var times = Object.create(null);
        times[id] = nextChangeTime(previous);
        var change = {};
        if (type === 'highlights') {
            if (!chapter) return;
            change.highlights = Object.create(null);
            change.highlights[chapter] = times;
        } else {
            change[type] = times;
        }
        try { mergeTombstones(bookId, change); }
        catch (e) { console.warn('[同步] 无法记录删除:', e); }
    }

    function recordHighlightDeletion(pageKey, id, previous) {
        var match = /^\/([^/]+)\/([^/]+)$/.exec(pageKey);
        if (match) recordDeletion(match[1], 'highlights', id, previous, match[2]);
    }

    // 批量同步只扫描一次 localStorage，排除书城等非阅读视图的滚动键。
    function collectChapterData() {
        var ls = win.localStorage;
        var byBook = Object.create(null);
        for (var i = 0; i < ls.length; i++) {
            var key = ls.key(i);
            var match = /^bk_(chapter_read|scroll):([^/]+)\/([^/]+)$/.exec(key);
            if (!match) continue;
            var data = byBook[match[2]] || (byBook[match[2]] = {});
            var value = ls.getItem(key);
            if (match[1] === 'chapter_read') {
                if (value === '1') (data.chapterReads || (data.chapterReads = [])).push(match[3]);
            } else if (value !== null) {
                (data.scroll || (data.scroll = Object.create(null)))[match[3]] = value;
            }
        }
        return byBook;
    }

    /** 无数据返回 null；同步严格模式不把读取失败当作空数据导出。 */
    function collectUserData(bookId, strict, chapterData) {
        try {
            var ls = win.localStorage;
            var data = {};
            var fields = { progress: 'bk_progress:', lastReadTs: 'bk_lastread_ts:', pdfPos: 'bk_pdf_pos:',
                pdfBookmarks: 'bk_pdf_bm:', pdfHighlights: 'bk_pdf_hl:' };
            Object.keys(fields).forEach(function (field) {
                var value = ls.getItem(fields[field] + bookId);
                if (value !== null) data[field] = value;
            });
            var chapters = (chapterData || collectChapterData())[bookId];
            if (chapters) Object.assign(data, chapters);
            var deleted = mergeTombstones(bookId);
            if (Object.keys(deleted).length) data.tombstones = deleted;
            return Object.keys(data).length ? data : null;
        } catch (e) {
            if (strict) throw e;
            return null;
        }
    }

    win.BK = win.BK || {};
    win.BK.SyncData = Object.assign(win.BK.SyncData || {}, {
        nextChangeTime: nextChangeTime,
        saveReadingPosition: saveReadingPosition,
        resetReadingInput: resetReadingInput,
        collectUserData: collectUserData,
        collectChapterData: collectChapterData,
        validateTombstones: validateTombstones,
        mergeTombstones: mergeTombstones,
        recordDeletion: recordDeletion,
        recordHighlightDeletion: recordHighlightDeletion
    });
})(window);
