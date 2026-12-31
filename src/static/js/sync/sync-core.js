/**
 * sync-core.js — ZIP、局域网和 WebDAV 共用的 v4 数据层。
 * manifest.json + shelf.json + books/<同步 ID>/{book.json, userdata.json}。
 * data 只有书目和阅读数据；full 另含章节、原始 PDF（可附目录）或转换后的书文件。
 * opts.importStore / zlStore / pdfStore 可注入，默认使用业务层的 localForage 实例。
 */
(function (win) {
    'use strict';

    var MANIFEST_VERSION = 4;
    var ALIASES_KEY = 'sync_book_ids';
    var pendingImport = Promise.resolve();

    function _getDeviceName() {
        try {
            var name = win.localStorage.getItem('bk_device_name');
            if (name) return name;
        } catch (e) { /* ignore */ }
        return '书报-' + Math.random().toString(16).slice(2, 6).toUpperCase();
    }

    function _stores(opts) {
        var im = win.ImportManager;
        var dm = win.DataManager;
        return {
            importStore: opts.importStore || (im && im.getImportStore && im.getImportStore()),
            zlStore: opts.zlStore || (dm && dm.getZlStore && dm.getZlStore()),
            pdfStore: opts.pdfStore || (im && im.getPdfDataStore && im.getPdfDataStore())
        };
    }

    function _checkId(id) {
        if (typeof id !== 'string' || !id || /[\\/\x00-\x1f]/.test(id) || id === '.' || id === '..' ||
                Object.prototype.hasOwnProperty.call(Object.prototype, id)) throw new Error('无效的书籍 ID');
        return id;
    }

    // 完整包首次导入非书城书时生成本地 ID。后续两个方向（包括 WebDAV 文件名）
    // 均沿用源 ID；只采信 imported_ids 中仍在库的映射，不能按标题猜测或复活被移除的书。
    async function _readAliases(store) {
        var byLocal = Object.create(null), bySource = Object.create(null);
        var saved = store && await store.getItem(ALIASES_KEY);
        if (saved) {
            var ids = new Set(await store.getItem('imported_ids') || []);
            Object.keys(saved).forEach(function (source) {
                var local = saved[source];
                if (!ids.has(local)) return;
                bySource[_checkId(source)] = _checkId(local);
                byLocal[local] = source;
            });
        }
        return { byLocal: byLocal, bySource: bySource };
    }

    function _shelfId(rec) { return rec && (rec.bookId || rec.id); }

    function _isObject(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function _checkNumber(value) {
        if ((typeof value !== 'string' && typeof value !== 'number') ||
                !String(value).trim() || !Number.isFinite(Number(value)) || Number(value) < 0) {
            throw new Error('阅读位置或时间格式错误');
        }
    }

    function _checkRows(rows) {
        if (!Array.isArray(rows)) throw new Error('书签或划线格式错误');
        rows.forEach(function (row) {
            if (!_isObject(row) || (row.id != null && typeof row.id !== 'string' && typeof row.id !== 'number')) {
                throw new Error('书签或划线条目格式错误');
            }
            if (row.timestamp != null) _checkNumber(row.timestamp);
            if (row.updatedAt != null) _checkNumber(row.updatedAt);
        });
        return rows;
    }

    // 所有会影响合并判断的字段先校验，再写入任何一处业务存储。
    function _validateUserData(data) {
        if (!_isObject(data)) throw new Error('userdata.json 格式错误');
        ['bookmarks', 'highlights', 'chapterReads'].forEach(function (key) {
            if (data[key] !== undefined && !Array.isArray(data[key])) throw new Error(key + ' 格式错误');
        });
        ['lastReadTs', 'progress', 'pdfPos'].forEach(function (key) {
            if (data[key] !== undefined) _checkNumber(data[key]);
        });
        (data.chapterReads || []).forEach(_checkNumber);
        if (data.scroll !== undefined) {
            if (!_isObject(data.scroll)) throw new Error('滚动位置格式错误');
            Object.keys(data.scroll).forEach(function (chapter) {
                _checkNumber(chapter);
                _checkNumber(data.scroll[chapter]);
            });
        }
        if (data.bookmarks) _checkRows(data.bookmarks);
        if (data.highlights) data.highlights.forEach(function (page) { _checkRows(page.highlights); });
        if (data.pdfBookmarks !== undefined) data.pdfBookmarks = _pdfArray(data.pdfBookmarks);
        if (data.pdfHighlights !== undefined) data.pdfHighlights = _pdfArray(data.pdfHighlights);
        if (data.tombstones !== undefined) win.BK.SyncData.validateTombstones(data.tombstones);
    }

    function _remapUserData(data, from, to) {
        (data.bookmarks || []).forEach(function (bm) {
            if (!bm || typeof bm !== 'object' || (bm.bookId && bm.bookId !== from)) throw new Error('书签与书籍 ID 不匹配');
            bm.bookId = to;
            if (!bm.path) return;
            // BKBookmark.addCurrent 写的是相对路径，旧包也可能带前导斜杠。
            var path = bm.path.replace(/^\/+/, '');
            if (path.split('/')[0] !== from) throw new Error('书签路径与书籍 ID 不匹配');
            bm.path = to + path.substring(from.length);
        });
        (data.highlights || []).forEach(function (page) {
            var prefix = '/' + from + '/';
            if (!page || typeof page.key !== 'string' || page.key.indexOf(prefix) !== 0 ||
                    !/^[^/]+$/.test(page.key.slice(prefix.length))) throw new Error('划线与书籍 ID 不匹配');
            page.key = '/' + to + '/' + page.key.slice(prefix.length);
        });
        return data;
    }

    function _groupByBook(rows, keyOf) {
        var grouped = Object.create(null);
        rows.forEach(function (row) {
            var id = row && keyOf(row);
            if (id) (grouped[id] || (grouped[id] = [])).push(row);
        });
        return grouped;
    }

    // WebDAV 的指纹与实际发送内容必须来自同一份不可变快照。只扫描一次书签、划线和章节键。
    async function _snapshots(bookIds, aliases, allowOffShelf) {
        var shelf = Object.create(null);
        var rows = win.BKShelf && win.BKShelf.all ? win.BKShelf.all() : [];
        rows.forEach(function (rec) { if (_shelfId(rec)) shelf[_shelfId(rec)] = rec; });
        var ids = bookIds && bookIds.length ? bookIds : Object.keys(shelf);
        var result = Object.create(null);
        if (!ids.length) return result;
        var reads = await Promise.all([
            win.BKBookmark && win.BKBookmark.getAll ? win.BKBookmark.getAll(true) : [],
            win.BKStorage && win.BKStorage.getAllPages ? win.BKStorage.getAllPages(true) : []
        ]);
        var bookmarks = _groupByBook(reads[0], function (bm) { return bm.bookId; });
        var pages = _groupByBook(reads[1], function (page) { return page.key && page.key.split('/')[1]; });
        var sync = win.BK.SyncData;
        var chapters = sync.collectChapterData();
        ids.forEach(function (id) {
            _checkId(id);
            var local = aliases.bySource[id] || id;
            var source = aliases.byLocal[local] || local;
            if (!shelf[local] && !allowOffShelf) return;
            var data = Object.assign({ schema: MANIFEST_VERSION }, sync.collectUserData(local, true, chapters));
            data.bookmarks = bookmarks[local] || [];
            data.highlights = pages[local] || [];
            data.scroll = data.scroll || {};
            if (data.chapterReads) data.chapterReads.sort();
            data.highlights.sort(function (a, b) { return a.key.localeCompare(b.key); });
            // 业务层会原地修改书签对象；不要把活动引用交给异步压缩和指纹计算。
            var snapshot = JSON.parse(JSON.stringify({ shelf: shelf[local] || null, userData: data }));
            if (snapshot.shelf) {
                if (snapshot.shelf.bookId) snapshot.shelf.bookId = source;
                if (snapshot.shelf.id) snapshot.shelf.id = source;
            }
            _remapUserData(snapshot.userData, local, source);
            result[source] = snapshot;
        });
        return result;
    }

    /** @returns {Promise<Object>} 同步 ID → {shelf, userData}，仅含在架书籍。 */
    async function collectBookSnapshots(bookIds) {
        return _snapshots(bookIds, await _readAliases(_stores({}).importStore), false);
    }

    function _remapBook(book, id) {
        book.id = id;
        (book.chapters || []).forEach(function (chapter) {
            if (!Array.isArray(chapter.content)) return;
            chapter.content.forEach(function (item) {
                if (item && item.type === 'pdf_page') item.pdfBookId = id;
            });
        });
        return book;
    }

    function _metadata(book, id) {
        // 仅允许书目字段：不能把章节、内联图片、WebDAV 来源路径等带到仅数据通道。
        var meta = { id: id };
        if (book) ['title', 'author', 'format', 'language', 'chapter_count'].forEach(function (key) {
            if (typeof book[key] === 'string' || typeof book[key] === 'number') meta[key] = book[key];
        });
        return meta;
    }

    async function _writeFull(folder, book, local, source, stores) {
        if (!book || !Array.isArray(book.chapters) || !book.chapters.length) {
            throw new Error('缺少书籍正文，请先下载或使用仅阅读数据：' + local);
        }
        var copy = _remapBook(JSON.parse(JSON.stringify(book)), source);
        folder.file('book.json', JSON.stringify(copy));
        if (win.BK.SyncShared.isPdfBookData(book)) {
            var pdf = stores.pdfStore && await stores.pdfStore.getItem('pdf:' + local);
            if (!pdf || !(pdf.byteLength || pdf.size)) throw new Error('缺少 PDF 原件：' + local);
            folder.file('original.pdf', pdf);
            var outline = stores.importStore && await stores.importStore.getItem('pdf-outline:' + local);
            if (Array.isArray(outline) && outline.length) folder.file('pdf-outline.json', JSON.stringify(outline));
            return;
        }
        var format = (book.format || 'txt').toLowerCase();
        var convert = win.BK.BookConvert;
        if (!convert) {
            folder.file('book.' + (format === 'md' || format === 'epub' ? format : 'txt'), _fallbackText(book));
        } else if (format === 'epub') {
            folder.file('book.epub', await convert.bookToEpub(book));
        } else if (format === 'md') {
            folder.file('book.md', convert.bookToMd(book));
        } else {
            folder.file('book.txt', convert.bookToText(book));
        }
    }

    /** bookIds 缺省/空数组导出整架；单书数据包可复用 collectBookSnapshots 的结果。 */
    async function generateZipBytes(mode, opts) {
        mode = mode || 'data';
        opts = opts || {};
        if (mode !== 'data' && mode !== 'full') throw new Error('无效的导出模式：' + mode + '（仅支持 data / full）');
        if (!win.JSZip) throw new Error('JSZip 未加载，无法打包');
        var stores = _stores(opts);
        var aliases = await _readAliases(stores.importStore);
        var snapshots = mode === 'data' && opts.snapshots || await _snapshots(opts.bookIds, aliases, true);
        var ids = opts.bookIds && opts.bookIds.length ? opts.bookIds : Object.keys(snapshots);
        if (!ids.length) throw new Error('书架为空，无可导出的书籍');
        var zip = new win.JSZip();
        var books = zip.folder('books');
        var shelf = [], seen = new Set();
        // 逐书读内容，避免同时持有多本大书及其二进制副本。
        for (var i = 0; i < ids.length; i++) {
            var id = _checkId(ids[i]);
            var source = aliases.byLocal[id] || id;
            if (seen.has(source)) continue;
            seen.add(source);
            var local = aliases.bySource[source] || source;
            var snapshot = snapshots[source];
            if (!snapshot || !snapshot.userData || (snapshot.shelf && _shelfId(snapshot.shelf) !== source)) {
                throw new Error('书籍快照缺失或不匹配：' + source);
            }
            if (snapshot.shelf) {
                if (win.BKShelf && win.BKShelf.validateSynced) win.BKShelf.validateSynced(snapshot.shelf);
                shelf.push(snapshot.shelf);
            }
            // 按导入规则验证即将发出的内容；校验过程会解析 PDF 数组，不可改动指纹所用的快照。
            var raw = JSON.stringify(snapshot.userData);
            var checked = JSON.parse(raw);
            _validateUserData(checked);
            _remapUserData(checked, source, source);
            var folder = books.folder(source);
            folder.file('userdata.json', raw);
            var book = await win.BK.SyncShared.getBookData(local, stores);
            if (mode === 'full') await _writeFull(folder, book, local, source, stores);
            else folder.file('book.json', JSON.stringify(_metadata(book, source)));
        }
        zip.file('shelf.json', JSON.stringify(shelf));
        zip.file('manifest.json', JSON.stringify({ version: MANIFEST_VERSION, mode: mode,
            exportedAt: new Date().toISOString(), deviceName: _getDeviceName() }));
        return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    }

    /** BookConvert 未加载时的退化文本拼接。 */
    function _fallbackText(bookData) {
        var title = (bookData && bookData.title) || (bookData && bookData.id) || '未知';
        var chapters = (bookData && bookData.chapters) || [];
        var lines = [title, ''];
        for (var c = 0; c < chapters.length; c++) {
            var content = chapters[c].content;
            if (typeof content === 'string') {
                lines.push(content);
            } else if (Array.isArray(content)) {
                for (var i = 0; i < content.length; i++) {
                    if (content[i] && content[i].text) lines.push(content[i].text);
                }
            }
            lines.push('');
        }
        return lines.join('\n');
    }

    function exportData(mode, opts) {
        return generateZipBytes(mode, opts).then(function (bytes) {
            var date = new Date();
            var dateStr = date.getFullYear() + '-' +
                ('0' + (date.getMonth() + 1)).slice(-2) + '-' +
                ('0' + date.getDate()).slice(-2);
            var filename = 'bk-book-' + dateStr + '.zip';
            if (win.BK && win.BK.Export && win.BK.Export.exportBinary) {
                return win.BK.Export.exportBinary(bytes, filename, 'application/zip', {
                    chooseDestination: true,
                    successMsg: mode === 'full' ? '已导出完整数据包' : '已导出同步数据'
                });
            }
            return _fallbackBinaryDownload(bytes, filename);
        });
    }

    /** 兜底：二进制下载（无 BK.Export 时的降级） */
    function _fallbackBinaryDownload(bytes, filename) {
        return new Promise(function (resolve, reject) {
            try {
                var blob = new Blob([bytes], { type: 'application/zip' });
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                setTimeout(function () {
                    if (a.parentNode) a.parentNode.removeChild(a);
                    URL.revokeObjectURL(url);
                    resolve({});
                }, 100);
            } catch (e) { reject(e); }
        });
    }

    // ── 阅读进度、书签与批注合并 ──────────────────────────────────────────────

    function _time(row) { return Math.max(Number(row.updatedAt) || 0, Number(row.timestamp) || 0); }

    function _preferRow(item, prev) {
        var next = _time(item), current = _time(prev);
        if (next !== current) return next > current;
        // 同毫秒并发编辑或旧包缺少时间时，优先保留有批注的版本，再按固定顺序择一。
        // 不能依赖谁是本机或最后导入者，否则两台设备每次交换后仍各有一个版本。
        if (!!item.note !== !!prev.note) return !!item.note;
        return JSON.stringify(item) < JSON.stringify(prev);
    }

    // PDF 书签按页、其他标记按 id。无稳定标识的历史条目只做完全相等去重，不推断删除。
    function _mergeRows(local, incoming, deleted, byPage) {
        var rows = new Map();
        local.concat(incoming).forEach(function (item) {
            if (!item || typeof item !== 'object') throw new Error('书签或划线格式错误');
            var id = byPage ? item.page : item.id;
            if (id && deleted && deleted[id] && _time(item) <= deleted[id]) return;
            var key = id ? 'id:' + id : 'raw:' + JSON.stringify(item);
            var prev = rows.get(key);
            if (!prev || _preferRow(item, prev)) rows.set(key, item);
        });
        return Array.from(rows.values());
    }

    function _pdfArray(value) {
        if (typeof value === 'string') value = JSON.parse(value);
        return _checkRows(value);
    }

    function _mergePdf(bookId, incoming, deleted, byPage) {
        if (incoming === undefined && !deleted) return;
        var key = (byPage ? 'bk_pdf_bm:' : 'bk_pdf_hl:') + bookId;
        var raw = win.localStorage.getItem(key);
        var local = raw === null ? [] : _pdfArray(raw);
        var merged = _mergeRows(local, incoming || [], deleted, byPage);
        win.localStorage.setItem(key, JSON.stringify(merged));
        // 阅读器缓存按书懒加载；只写 localStorage 会被下一次界面编辑的旧数组反向覆盖。
        var pdf = win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.state;
        var read = pdf && (byPage ? pdf.bookmarks : pdf.highlights);
        if (read) {
            var cache = read(bookId);
            cache.length = 0;
            merged.forEach(function (row) { cache.push(row); });
        }
    }

    function _mergeProgress(data, bookId) {
        var ls = win.localStorage;
        var localTs = Number(ls.getItem('bk_lastread_ts:' + bookId)) || 0;
        var importTs = Number(data.lastReadTs) || 0;
        var newer = importTs > localTs;
        function mergeValue(key, value) {
            if (value == null || (!newer && ls.getItem(key) !== null)) return false;
            ls.setItem(key, value);
            return true;
        }
        mergeValue('bk_progress:' + bookId, data.progress);
        mergeValue('bk_pdf_pos:' + bookId, data.pdfPos);
        (data.chapterReads || []).forEach(function (chapter) {
            if (chapter) ls.setItem('bk_chapter_read:' + bookId + '/' + chapter, '1');
        });
        Object.keys(data.scroll || {}).forEach(function (chapter) {
            var path = bookId + '/' + chapter;
            if (mergeValue('bk_scroll:' + path, data.scroll[chapter])) {
                try { win.sessionStorage.removeItem('bk_tmp_scroll:' + path); } catch (e) { /* 非持久缓存 */ }
            }
        });
        // 时间戳最后提交，避免写入中断导致重试时误判本地已经追平。
        if (newer) {
            ls.setItem('bk_lastread_ts:' + bookId, String(importTs));
            win.BK.SyncData.resetReadingInput(bookId);
        }
    }

    async function _mergeBookmarks(bookId, incoming, deleted) {
        if (!incoming.length && !deleted) return;
        var bm = win.BKBookmark;
        if (!bm || !bm.getAll || !bm._save) throw new Error('书签存储不可用');
        var all = await bm.getAll(true);
        var mine = [], others = [];
        all.forEach(function (row) { (row.bookId === bookId ? mine : others).push(row); });
        var merged = others.concat(_mergeRows(mine, incoming, deleted));
        merged.sort(function (a, b) { return _time(b) - _time(a); });
        await bm._save(merged, true);
    }

    async function _mergeHighlights(bookId, pages, deleted) {
        if (!pages.length && !deleted) return;
        var storage = win.BKStorage;
        if (!storage || !storage.getPage || !storage.setPage) throw new Error('划线存储不可用');
        var pending = Object.create(null);
        pages.forEach(function (page) {
            if (!Array.isArray(page.highlights)) throw new Error('划线格式错误');
            var chapter = page.key.split('/')[2];
            pending[chapter] = (pending[chapter] || []).concat(page.highlights);
        });
        Object.keys(deleted || {}).forEach(function (chapter) {
            if (!pending[chapter]) pending[chapter] = [];
        });
        var hl = win.BKHighlight;
        var chapters = Object.keys(pending);
        for (var i = 0; i < chapters.length; i++) {
            var ch = chapters[i];
            var key = '/' + bookId + '/' + ch;
            if (hl && hl._waitForSaves) await hl._waitForSaves(key);
            var local = await storage.getPage(key, true);
            var merged = _mergeRows(local, pending[ch], deleted && deleted[ch]);
            await storage.setPage(key, merged, true);
            if (hl && hl.getPageKey && hl.getPageKey() === key && hl.restoreHighlights) {
                hl.restoreHighlights(true);
            }
        }
    }

    async function _mergeUserData(bookId, data) {
        var deleted = win.BK.SyncData.mergeTombstones(bookId, data.tombstones);
        await _mergeBookmarks(bookId, data.bookmarks || [], deleted.bookmarks);
        await _mergeHighlights(bookId, data.highlights || [], deleted.highlights);
        _mergePdf(bookId, data.pdfBookmarks, deleted.pdfBookmarks, true);
        _mergePdf(bookId, data.pdfHighlights, deleted.pdfHighlights, false);
        _mergeProgress(data, bookId);
    }

    function _purged(id) { return win.localStorage.getItem('bk_purged:' + id) === '1'; }

    function _mergeShelf(bookId, rec) {
        if (!rec || _purged(bookId)) return;
        var shelf = win.BKShelf;
        if (shelf && shelf.mergeSynced) {
            shelf.mergeSynced(bookId, rec);
            return;
        }
        if (!shelf || !shelf.add || !shelf.get) throw new Error('书架存储不可用');
        var local = shelf.get(bookId);
        if (!local) {
            shelf.add(bookId, { addedAt: rec.addedAt, addedAtTs: rec.addedAtTs });
            local = shelf.get(bookId);
        }
        if (!local) throw new Error('写入书架失败');
        if (local.note == null && rec.note) shelf.updateNote(bookId, rec.note);
        if (local.rating == null && typeof rec.rating === 'number') shelf.updateRating(bookId, rec.rating);
        if (!local.finished && rec.finished) shelf.markRead(bookId, { completedAt: rec.completedAt });
        if (!local.pinned && rec.pinned) shelf.setPinned(bookId, true, rec.pinnedTs);
        if (!local.favorite && rec.favorite) shelf.setFavorite(bookId, true, rec.favoriteTs);
        // 书架 UI 使用容错写入；同步需要能向调用方报告容量不足等落盘失败。
        var saved = shelf.get(bookId);
        if (!saved || (rec.note && !saved.note) || (rec.rating && !saved.rating) ||
                (rec.finished && !saved.finished) || (rec.pinned && !saved.pinned) ||
                (rec.favorite && !saved.favorite)) throw new Error('书架记录未保存完整');
    }

    // ── 完整包导入 ──────────────────────────────────────────────────────────

    async function _readJson(zip, path) {
        var entry = zip.file(path);
        if (!entry) throw new Error(path + ' 未找到');
        try { return JSON.parse(await entry.async('string')); }
        catch (e) { throw new Error(path + ' 解析失败'); }
    }

    async function _savePdf(zip, dir, bookId, stores) {
        var entry = zip.file(dir + 'original.pdf');
        if (!entry || !stores.pdfStore) throw new Error('缺少 PDF 原件或存储不可用');
        var bytes = await entry.async('arraybuffer');
        if (!bytes.byteLength) throw new Error('PDF 原件为空');
        await stores.pdfStore.setItem('pdf:' + bookId, bytes);
        if (zip.file(dir + 'pdf-outline.json') && stores.importStore) {
            var outline = await _readJson(zip, dir + 'pdf-outline.json');
            await stores.importStore.setItem('pdf-outline:' + bookId, outline);
        }
    }

    async function _saveFull(zip, dir, book, city, stores, aliases) {
        if (!book || !Array.isArray(book.chapters) || !book.chapters.length) throw new Error('完整包缺少书籍正文');
        var source = book.id;
        var pdf = win.BK.SyncShared.isPdfBookData(book);
        var dm = win.DataManager;
        if (city) {
            // 已下载的书连同 PDF 原件都不覆盖。purged 书不走会清除移出标记的 cacheBook。
            if (dm && dm.isBookDownloaded && await dm.isBookDownloaded(source)) return { id: source, skipped: true };
            if (pdf) await _savePdf(zip, dir, source, stores);
            if (!_purged(source) && dm && dm.cacheBook) await dm.cacheBook(source, book);
            else if (stores.zlStore) await stores.zlStore.setItem('zl_book:' + source, book);
            else throw new Error('书城存储不可用');
            return { id: source };
        }

        var store = stores.importStore;
        if (!store) throw new Error('导入书存储不可用');
        var local = aliases.bySource[source] || source;
        if (await store.getItem('imported_book:' + local)) return { id: local };
        local = win.BK.SyncShared.generateBookId();
        _remapBook(book, local);
        // 先写原件再发布索引；失败时不能让没有原件的书出现在书架上。
        if (pdf) await _savePdf(zip, dir, local, stores);
        await store.setItem('imported_book:' + local, book);
        aliases.bySource[source] = local;
        aliases.byLocal[local] = source;
        await store.setItem(ALIASES_KEY, aliases.bySource);
        var ids = await store.getItem('imported_ids') || [];
        if (ids.indexOf(local) < 0) await store.setItem('imported_ids', ids.concat(local));
        if (dm && dm.buildContentIndex) await dm.buildContentIndex(book);
        if (dm && dm.addToBookIndex) await dm.addToBookIndex(book);
        return { id: local };
    }

    async function _index() {
        var dm = win.DataManager;
        var idx = dm && dm.getCachedIndex && dm.getCachedIndex();
        if ((!idx || !idx.books || !idx.books.length) && dm && dm.loadIndex) {
            try { idx = await dm.loadIndex(); } catch (e) { /* 离线时仍能同步已在库的书 */ }
        }
        return idx;
    }

    // 串行处理每本书，校验和持久化均以实际书 ID 为准。单本失败不污染其他书的计数和入架。
    async function _importBook(zip, name, context) {
        var dir = 'books/' + name + '/';
        var book = zip.file(dir + 'book.json') ? await _readJson(zip, dir + 'book.json') : null;
        var source = _checkId(book ? book.id : name);
        if (context.expected && context.expected !== source) throw new Error('单书同步 ID 不匹配');
        if (win.BKShelf && win.BKShelf.validateSynced && context.shelf[source]) {
            win.BKShelf.validateSynced(context.shelf[source]);
        }
        var aliases = context.aliases;
        var target = aliases.bySource[source] || source;
        var data = await _readJson(zip, dir + 'userdata.json');
        // WebDAV 迁移旧包时，即使本机缺书也要返回已校验的单书原始数据；不可把旧包正文一并上传。
        var raw = context.includeSnapshot ? JSON.parse(JSON.stringify(data)) : null;
        _validateUserData(data);
        _remapUserData(data, source, source);
        if (raw) context.snapshot = { shelf: context.shelf[source] || null, userData: raw };
        if (context.expected && (_purged(target) || _purged(source))) return 'skipped';
        var city = win.BK.SyncShared.resolveCityBook(context.index, source);
        var status = 'success';
        var stores = context.stores;
        if (context.mode === 'full') {
            var saved = await _saveFull(zip, dir, book, city, stores, aliases);
            target = saved.id;
            if (saved.skipped) status = 'skipped';
        } else if (!city && (book || context.expected)) {
            // 无 book.json 的旧手动包保留兼容；有书目时不能为缺少原书的设备创建幽灵书。
            var exists = stores.importStore && await stores.importStore.getItem('imported_book:' + target);
            if (!exists && stores.zlStore && target.indexOf('imported-') !== 0) {
                exists = await stores.zlStore.getItem('zl_book:' + target);
            }
            if (!exists) return 'skipped';
        }
        if (target !== source) _remapUserData(data, source, target);
        await _mergeUserData(target, data);
        _mergeShelf(target, context.shelf[source] || (context.mode === 'full' && !city ? {} : null));
        return status;
    }

    async function _importZip(fileOrBytes, opts) {
        opts = opts || {};
        if (!win.JSZip) throw new Error('JSZip 未加载，无法解析 ZIP');
        var zip = await win.JSZip.loadAsync(fileOrBytes);
        var manifest;
        try { manifest = await _readJson(zip, 'manifest.json'); } catch (e) { throw new Error('不是有效的书籍数据包'); }
        if (!manifest || !manifest.version) throw new Error('不是有效的书籍数据包');
        if (manifest.version < MANIFEST_VERSION) throw new Error('此包由旧版本导出，请重新导出');
        if (manifest.version !== MANIFEST_VERSION) throw new Error('不支持的包版本（期望 v' + MANIFEST_VERSION + '）');
        var mode = manifest.mode;
        if (mode !== 'full' && mode !== 'data') throw new Error('不支持的数据包模式');
        var dirs = new Set();
        zip.forEach(function (path) {
            var match = /^books\/([^/]+)\/(book|userdata)\.json$/.exec(path);
            if (match) dirs.add(match[1]);
        });
        var expected = opts.expectedBookId == null ? null : _checkId(opts.expectedBookId);
        if (expected && (mode !== 'data' || dirs.size !== 1 || !dirs.has(expected))) {
            throw new Error('不是指定书籍的单书阅读数据包');
        }
        var records = zip.file('shelf.json') ? await _readJson(zip, 'shelf.json') : [];
        if (!Array.isArray(records)) throw new Error('书架数据格式错误');
        var shelf = Object.create(null);
        records.forEach(function (rec) {
            var id = _shelfId(rec);
            if (id && (!expected || id === expected)) shelf[_checkId(id)] = rec;
        });
        var stores = _stores(opts);
        var context = { stores: stores, mode: mode, expected: expected, shelf: shelf, includeSnapshot: expected && opts.includeSnapshot,
            aliases: await _readAliases(stores.importStore), index: await _index() };
        var result = { success: 0, skipped: 0, failed: 0, errors: [] };
        var names = Array.from(dirs);
        // 兼容旧的纯书架补缺包。含书目录时，旧版单书导出夹带的其它书架记录一律不合并。
        if (!names.length) {
            if (mode === 'full' || !records.length) throw new Error('数据包没有书籍');
            Object.keys(shelf).forEach(function (source) {
                _mergeShelf(context.aliases.bySource[source] || source, shelf[source]);
            });
        }
        for (var i = 0; i < names.length; i++) {
            var name = names[i];
            try {
                var status = await _importBook(zip, name, context);
                result[status]++;
            } catch (e) {
                result.failed++;
                result.errors.push({ id: name, error: e && e.message || String(e) });
            }
            if (opts.onProgress) opts.onProgress(i + 1, names.length, name);
        }
        if (context.snapshot && !result.failed) result.snapshot = context.snapshot;
        try { win.dispatchEvent(new win.CustomEvent('bk:data-synced')); } catch (e) {}
        return result;
    }

    /**
     * opts.expectedBookId 限制 WebDAV 只能合并对应的单书 data 包（包括书签和划线）。
     * 同时传 includeSnapshot 时，result.snapshot 返回该书合并前的 {shelf,userData}。
     * @returns {Promise<{success:number, skipped:number, failed:number, errors:Array}>}
     */
    function importFromZip(fileOrBytes, opts) {
        // ZIP、LAN 和 WebDAV 共用 imported_ids、同步 ID 映射和书签整库读改写，必须跨通道串行。
        var result = pendingImport.then(function () { return _importZip(fileOrBytes, opts); });
        pendingImport = result.catch(function () {});
        return result;
    }

    win.BK = win.BK || {};
    win.BK.SyncCore = {
        collectBookSnapshots: collectBookSnapshots,
        generateZipBytes: generateZipBytes,
        exportData: exportData,
        importFromZip: importFromZip
    };
})(window);
