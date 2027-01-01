/**
 * 划线标记与笔记功能
 * 支持文本选中后划线、添加笔记、保存到本地存储、恢复划线
 *
 * 数据模型：{id, start, end, text, color, underline, note, timestamp}
 * underline/note 字段为新增，旧数据读取时自动补默认值。
 * 存储后端：localForage (IndexedDB)，每页独立一个键
 */
'use strict';

    // ─── IndexedDB 存储适配层 ─────────────────────────────────────────────
    var BKStorage = (function () {
        var _store = null;
        var MIGRATED_KEY = 'bk_hl_migrated';
        var MIGRATED_VER = '1';

        function init() {
            if (typeof localforage === 'undefined') {
                console.warn('[划线] localforage 未加载，降级到 localStorage');
                return _initLegacy();
            }
            _store = localforage.createInstance({
                driver:      [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
                name:        'books',
                storeName:   'highlights',
                description: '书报划线笔记'
            });
            return Promise.resolve();
        }

        function _normalizePath(path) {
            return path
                .replace(/^\/android_asset\/public/, '')
                .replace(/^\/public(?=\/)/, '')
                .replace(/^\/index\.html$/, '/');
        }

        // localForage 不可用时的 localStorage Promise 包装（接口一致）
        function _initLegacy() {
            _store = {
                getItem: function (key) {
                    return Promise.resolve().then(function () {
                        var all = JSON.parse(localStorage.getItem('bk_highlights') || '{}');
                        return all[key] || null;
                    });
                },
                setItem: function (key, val) {
                    return Promise.resolve().then(function () {
                        var all = JSON.parse(localStorage.getItem('bk_highlights') || '{}');
                        all[key] = val;
                        localStorage.setItem('bk_highlights', JSON.stringify(all));
                    });
                },
                clear: function () {
                    return Promise.resolve().then(function () {
                        localStorage.removeItem('bk_highlights');
                    });
                }
            };
            return Promise.resolve();
        }

        function getPage(pathname, strict) {
            if (!_store) init();
            return _store.getItem(pathname).then(function (arr) {
                if (strict && arr != null && !Array.isArray(arr)) throw new Error('划线数据格式错误');
                return Array.isArray(arr) ? arr : [];
            }).catch(function (e) {
                if (strict) throw e;
                return [];
            });
        }

        function setPage(pathname, arr, rejectOnFailure) {
            return _store.setItem(pathname, arr).catch(function (e) {
                console.error('[划线] 保存失败:', e);
                if (rejectOnFailure) throw e;
            });
        }

        function clear(removedPages) {
            return _store ? _store.clear().then(function () {
                if (!removedPages || !window.BK || !window.BK.SyncData) return;
                removedPages.forEach(function (page) {
                    page.highlights.forEach(function (hl) {
                        window.BK.SyncData.recordHighlightDeletion(page.key, hl.id, hl);
                    });
                });
            }).catch(function (e) {
                console.error('[划线] 清除失败:', e);
            }) : Promise.resolve();
        }

        /** 获取所有存储键（供笔记汇总遍历使用） */
        function getAllKeys(strict) {
            if (!_store) init();
            if (_store.keys) return _store.keys().catch(function (e) {
                if (strict) throw e;
                return [];
            });
            // localStorage 降级
            return Promise.resolve().then(function () {
                try {
                    return Object.keys(JSON.parse(localStorage.getItem('bk_highlights') || '{}'));
                } catch (e) {
                    if (strict) throw e;
                    return [];
                }
            });
        }

        /** 获取所有页的划线数据（供笔记汇总使用） */
        function getAllPages(strict) {
            return getAllKeys(strict).then(function (keys) {
                return Promise.all(keys.map(function (key) {
                    return getPage(key, strict).then(function (arr) {
                        return arr.length ? { key: key, highlights: arr } : null;
                    });
                })).then(function (pages) { return pages.filter(Boolean); });
            });
        }

        return { init: init, getPage: getPage, setPage: setPage, clear: clear, getAllKeys: getAllKeys, getAllPages: getAllPages };
    })();

var BKHighlight = {

        // ─── 配置 ─────────────────────────────────────────────────
        config: {
            storageKey: 'bk_highlights',
            colors: {
                yellow: '#E8D18C',
                green:  '#A8D4B0',
                blue:   '#9DC0D4',
                pink:   '#D9A5A6'
            },
            /** 颜色选择圆点的纯色显示（半透明在白底面板上不够醒目） */
            dotColors: {
                yellow: '#D4A843',
                green:  '#6DA880',
                blue:   '#6A9DB5',
                pink:   '#C4787A'
            },
            defaultColor: 'yellow'
        },

        highlights: [],

        // 操作状态
        _pendingRange:       null,
        _pendingHighlightId: null,
        _selectedColor:      'yellow',
        _selectedUnderline:  false,
        _pointerDown:        false,
        _restoreGen:         0,
        _pendingSaves:       {},
};
