'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { JSDOM } = require('jsdom');
const JSZip = require('jszip');

const source = readFileSync(join(__dirname, '../src/static/js/sync/sync-webdav.js'), 'utf8');
const config = { id: 'home', startPath: '/我的/同步/' };
const base = '我的/同步/bk-sync/';
const manifest = base + 'manifest-v2.json';
const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const unpack = value => JSON.parse(new TextDecoder().decode(value));

function snapshot(id, ts, notes = []) {
    return { shelf: { bookId: id }, userData: {
        lastReadTs: String(ts), bookmarks: notes.map(id => ({ id }))
    } };
}

// 模拟持久的 WebDAV 目录：每次 GET 返回快照，PUT 在写入瞬间验证条件头。
function server() {
    const files = new Map();
    let version = 0;
    return {
        files, writes: [], reads: [],
        seed(path, data) { files.set(path, { data, etag: '"r' + (++version) + '"' }); },
        current() { return JSON.parse(files.get(manifest).data); },
        async ensureRemotePath(_, path) { this.directory = path; },
        async downloadFile(_, entry) {
            this.reads.push(entry.remotePath);
            const file = files.get(entry.remotePath);
            if (!file) throw Object.assign(new Error('not found'), { status: 404 });
            const { data, etag } = file;
            return typeof data === 'string' ? { text: data, etag } : { arrayBuffer: data.slice().buffer, etag };
        },
        async uploadFile(_, path, data, mime, progress, conditions) {
            this.writes.push({ path, conditions });
            if (this.beforeWrite) await this.beforeWrite(path);
            const current = files.get(path);
            if (current ? conditions?.['If-Match'] !== current.etag : conditions?.['If-None-Match'] !== '*') {
                throw Object.assign(new Error('写入冲突'), { status: 412 });
            }
            this.seed(path, data);
            return { status: current ? 204 : 201, size: data.length };
        }
    };
}

// 每个设备有独立的 localStorage、本地书架和导入器，服务端共享。
function device(t, dav, local = {}) {
    const { window: w } = new JSDOM('', { url: 'https://localhost/' });
    t.after(() => w.close());
    Object.defineProperty(w, 'crypto', { value: webcrypto });
    w.STMNSyncDav = dav;
    w.WebDavManager = { getSyncConfig: () => config };
    w.BK = { SyncCore: {
        async collectBookSnapshots() { return structuredClone(local); },
        async generateZipBytes(mode, { bookIds: [id], snapshots }) {
            assert.equal(mode, 'data');
            return bytes(snapshots[id]);
        },
        async importFromZip(buffer, { expectedBookId: id }) {
            const remote = unpack(buffer);
            assert.equal(remote.shelf.bookId, id);
            const old = local[id]?.userData;
            const notes = [...(old?.bookmarks || []), ...remote.userData.bookmarks].map(b => b.id);
            local[id] = snapshot(id, Math.max(+(old?.lastReadTs || 0), +remote.userData.lastReadTs), [...new Set(notes)]);
            return { success: 1, skipped: 0, failed: 0, errors: [] };
        }
    } };
    vm.runInNewContext(source, { window: w, console, TextEncoder, TextDecoder });
    return { w, local, sync: w.BK.SyncWebDAV.sync };
}

test('配置解密后只读取私人同步服务器，不能回落到浏览服务器或公开预设', async t => {
    const dav = server();
    const { w, sync } = device(t, dav, { a: snapshot('a', 10) });
    let ready = false;
    w.WebDavManager = {
        async ensureCryptoReady() { ready = true; },
        getSyncConfig() { assert.ok(ready); return null; },
        getActiveConfig: () => config
    };
    await assert.rejects(sync(), /未配置/);
    delete w.WebDavManager.getSyncConfig;
    await assert.rejects(sync(), /未配置/);
    await assert.rejects(sync({ ...config, preset: true }), /公共|私人/);
    assert.equal(dav.reads.length, 0);
    assert.equal(dav.writes.length, 0);
});

test('首次上传使用 startPath；同一时间戳的笔记也同步，重复同步不写入', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 10) });
    const b = device(t, dav);
    assert.equal((await a.sync()).pushed, 1);
    assert.equal(dav.directory + '/', base);
    assert.equal(dav.current().version, 2);
    const old = dav.current().books.book.file;
    assert.equal((await b.sync()).pulled, 1);
    assert.equal(dav.writes.length, 2);
    b.local.book = snapshot('book', 10, ['b']);
    assert.equal((await b.sync()).pushed, 1);
    assert.notEqual(dav.current().books.book.file, old);
    assert.equal((await a.sync()).pulled, 1);
    assert.deepEqual(a.local.book, b.local.book);
    await a.sync();
    await b.sync();
    assert.equal(dav.writes.length, 4);
});

test('两设备首次并发写同书时重新合并，保留双方笔记、其它书和更新的进度', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 10, ['A']) });
    const b = device(t, dav, { book: snapshot('book', 20, ['B']), other: snapshot('other', 1) });
    dav.beforeWrite = async path => {
        if (path !== manifest) return;
        dav.beforeWrite = null;
        assert.equal((await b.sync()).pushed, 2);
    };
    assert.equal((await a.sync()).errors.length, 0);
    const { books } = dav.current();
    assert.ok(books.other);
    assert.equal(books.book.ts, 20);
    const merged = unpack(dav.files.get(base + books.book.file).data);
    assert.deepEqual(merged.userData.bookmarks.map(b => b.id).sort(), ['A', 'B']);
    assert.equal(dav.writes.filter(r => r.path === manifest).length, 3);
});

test('本地恢复到旧进度但检查点仍在时，先合并原远端数据，不能直接覆盖较新进度', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 30, ['saved']) });
    await a.sync();
    a.local.book = snapshot('book', 10, ['restored']);
    const result = await a.sync();
    assert.equal(result.errors.length, 0);
    const rec = dav.current().books.book;
    assert.equal(rec.ts, 30);
    const saved = unpack(dav.files.get(base + rec.file).data);
    assert.deepEqual(saved.userData.bookmarks.map(b => b.id).sort(), ['restored', 'saved']);
});

test('清单写入失败不计成功，旧 ZIP 不变，下次可重试；持续冲突有上限', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 10) });
    await a.sync();
    const old = dav.current().books.book.file;
    a.local.book = snapshot('book', 30);
    dav.beforeWrite = async path => { if (path === manifest) throw new Error('断网'); };
    const failed = await a.sync();
    assert.equal(failed.pushed, 0);
    assert.match(failed.errors[0].error, /断网/);
    assert.equal(dav.current().books.book.file, old);
    assert.equal(unpack(dav.files.get(base + old).data).userData.lastReadTs, '10');
    let attempts = 0;
    dav.beforeWrite = async path => {
        if (path === manifest) {
            if (++attempts > 3) throw new Error('无限重试');
            throw Object.assign(new Error('冲突'), { status: 412 });
        }
    };
    const conflict = await a.sync();
    assert.equal(conflict.pushed, 0);
    assert.equal(conflict.errors.length, 1);
    assert.equal(attempts, 3);
    dav.beforeWrite = null;
    assert.equal((await a.sync()).pushed, 1);
    assert.equal(dav.current().books.book.ts, 30);
});

test('远端清单无效、未知版本或缺失强 ETag 时禁止覆盖', async t => {
    const dav = server();
    const { sync } = device(t, dav, { a: snapshot('a', 10) });
    for (const body of ['', 'not json', '{}', '{"version":3,"books":{}}', '{"version":2,"books":[]}',
        '{"version":2,"books":{"bad":{"ts":1,"file":"../x.zip"}}}']) {
        dav.seed(manifest, body);
        await assert.rejects(sync(), /清单|manifest/i);
    }
    for (const etag of [null, 'W/"weak"']) {
        dav.seed(manifest, '{"version":2,"books":{}}');
        dav.files.get(manifest).etag = etag;
        await assert.rejects(sync(), /ETag/i);
    }
    assert.equal(dav.writes.length, 0);
});

test('缺少指纹的 v2 条目经成功导入后补齐，重复同步不再回传', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 1) });
    const b = device(t, dav);
    await a.sync();
    const old = dav.current();
    delete old.books.book.signature;
    dav.seed(manifest, JSON.stringify(old));
    assert.equal((await b.sync()).pushed, 1);
    assert.match(dav.current().books.book.signature, /^[a-f0-9]{64}$/);
    await a.sync();
    await b.sync();
    assert.equal(dav.writes.length, 4);
});

test('在打包期间取消私人目标时停止发布，不再发起 PUT', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 1) });
    let enabled = true;
    const generate = a.w.BK.SyncCore.generateZipBytes;
    a.w.BK.SyncCore.generateZipBytes = async (...args) => {
        enabled = false;
        return generate(...args);
    };
    await assert.rejects(a.sync(config, { isCurrent: () => enabled }), /目标/);
    assert.equal(dav.writes.length, 0);
});

test('书架笔记、评分、已读、收藏、置顶的清空时间单独变化也会回传', async t => {
    const dav = server();
    const fields = ['noteUpdatedAt', 'ratingUpdatedAt', 'finishedUpdatedAt', 'favoriteUpdatedAt', 'pinnedUpdatedAt'];
    const a = realDevice(t, dav, fields);
    for (const field of fields) a.w.BKShelf.mergeSynced(field, { bookId: field, [field]: 100 });
    assert.equal((await a.sync()).pushed, 5);
    for (const field of fields) a.w.BKShelf.mergeSynced(field, { bookId: field, [field]: 200 });
    assert.equal((await a.sync()).pushed, 5);
    assert.equal((await a.sync()).pushed, 0);
    const b = realDevice(t, dav, fields);
    assert.equal((await b.sync()).pulled, 5);
    for (const field of fields) assert.equal(b.w.BKShelf.get(field)[field], 200);
});

test('导入失败或被跳过都不误报 pulled，失败后仍会重新导入', async t => {
    const dav = server();
    const a = device(t, dav, { a: snapshot('a', 10) });
    await a.sync();
    const b = device(t, dav);
    const core = b.w.BK.SyncCore;
    const original = core.importFromZip;
    core.importFromZip = async () => ({ success: 0, failed: 1, errors: [{ error: '写入失败' }] });
    const failed = await b.sync();
    assert.equal(failed.pulled, 0);
    assert.match(failed.errors[0].error, /写入失败/);
    core.importFromZip = async () => ({ success: 0, skipped: 1, errors: [] });
    assert.equal((await b.sync()).pulled, 0);
    core.importFromZip = original;
    assert.equal((await b.sync()).pulled, 1);
    assert.equal(dav.writes.length, 2);
});

test('首次迁移 v1：只读旧清单和 ZIP，新设备不再依赖会被旧端修改的文件', async t => {
    const dav = server();
    const legacy = bytes(snapshot('book', 12, ['old']));
    dav.seed(base + 'manifest.json', JSON.stringify({ version: 1, books: { book: { ts: 12, size: legacy.length } } }));
    dav.seed(base + 'book.zip', legacy);
    const a = device(t, dav);
    assert.equal((await a.sync()).pulled, 1);
    assert.notEqual(dav.current().books.book.file, 'book.zip');
    assert.ok(!dav.writes.some(({ path }) => path === base + 'book.zip' || path === base + 'manifest.json'));
    dav.seed(base + 'book.zip', bytes(snapshot('book', 50)));
    const b = device(t, dav);
    assert.equal((await b.sync()).pulled, 1);
    assert.deepEqual(b.local.book, snapshot('book', 12, ['old']));
});

test('下载期间的本地编辑不能被误记成已同步；打包期间的编辑在下一轮同步', async t => {
    const dav = server();
    const a = device(t, dav, { book: snapshot('book', 10) });
    const b = device(t, dav);
    await a.sync();
    await b.sync();
    a.local.book = snapshot('book', 12, ['A']);
    await a.sync();
    const download = dav.downloadFile.bind(dav);
    dav.downloadFile = async (cfg, entry) => {
        if (entry.name.endsWith('.zip')) {
            b.local.book = snapshot('book', 13, ['B']);
            dav.downloadFile = download;
        }
        return download(cfg, entry);
    };
    await b.sync();
    await b.sync();
    await a.sync();
    assert.equal(a.local.book.userData.lastReadTs, '13');
    assert.deepEqual(a.local.book.userData.bookmarks.map(b => b.id).sort(), ['A', 'B']);
    a.local.book = snapshot('book', 20);
    dav.beforeWrite = async path => {
        if (!path.endsWith('.zip')) return;
        a.local.book = snapshot('book', 21);
        dav.beforeWrite = null;
    };
    await a.sync();
    assert.equal(dav.current().books.book.ts, 20);
    await a.sync();
    assert.equal(dav.current().books.book.ts, 21);
});

test('纯拉取多本书不逐书全库扫描；合并期间新增的本地笔记下一轮仍能推送', async t => {
    const dav = server();
    const a = device(t, dav, { a: snapshot('a', 10), b: snapshot('b', 10) });
    const b = device(t, dav);
    await a.sync();
    const core = b.w.BK.SyncCore;
    const collect = core.collectBookSnapshots, merge = core.importFromZip;
    let scans = 0;
    core.collectBookSnapshots = async ids => { scans++; return collect(ids); };
    core.importFromZip = async (...args) => {
        const result = await merge(...args);
        if (args[1].expectedBookId === 'b') b.local.b = snapshot('b', 10, ['later']);
        return result;
    };
    const pulled = await b.sync();
    assert.equal(pulled.pulled, 2);
    assert.equal(pulled.pushed, 0);
    assert.equal(scans, 1);
    assert.equal((await b.sync()).pushed, 1);
    await a.sync();
    assert.deepEqual(a.local.b.userData.bookmarks, [{ id: 'later' }]);
});

test('迁移时损坏或缺失旧 ZIP 不得发布不完整 v2 清单', async t => {
    const dav = server();
    dav.seed(base + 'manifest.json', JSON.stringify({ version: 1, books: { lost: { ts: 12, size: 123 } } }));
    const a = device(t, dav, { local: snapshot('local', 12) });
    for (const missing of [true, false]) {
        if (!missing) dav.seed(base + 'lost.zip', new Uint8Array([1]));
        const result = await a.sync();
        assert.equal(result.pushed, 0);
        assert.equal(result.errors[0].id, 'lost');
        assert.ok(!dav.files.has(manifest));
    }
});

function realDevice(t, dav, cities = []) {
    const { w, sync } = device(t, dav);
    w.JSZip = JSZip;
    w.DataManager = { getCachedIndex: () => ({ books: cities.map(id => ({ id })) }) };
    const ctx = vm.createContext({ window: w, document: w.document, console, CustomEvent: w.CustomEvent });
    for (const file of ['shelf', 'sync/sync-shared', 'sync/sync-data-collect', 'sync/sync-core']) {
        vm.runInContext(readFileSync(join(__dirname, '../src/static/js', file + '.js'), 'utf8'), ctx);
    }
    return { w, sync };
}

test('真实 v4 单书快照：无阅读时间也回传 PDF 和书架变更，不回传无数据的占位书', async t => {
    const dav = server();
    const a = realDevice(t, dav, ['city']), b = realDevice(t, dav, ['city']);
    a.w.BKShelf.add('city');
    a.w.BKShelf.add('empty');
    a.w.BKShelf.setFavorite('city', true);
    assert.equal((await a.sync()).pushed, 1);
    assert.equal((await b.sync()).pulled, 1);
    assert.ok(b.w.BKShelf.get('city').favorite);
    assert.ok(!dav.current().books.empty);
    const pdf = JSON.stringify([{ page: 2, timestamp: 5, title: '笔记' }]);
    b.w.localStorage.setItem('bk_pdf_bm:city', pdf);
    assert.equal((await b.sync()).pushed, 1);
    assert.equal((await a.sync()).pulled, 1);
    assert.equal(a.w.localStorage.getItem('bk_pdf_bm:city'), pdf);
    await b.sync();
    assert.equal(dav.writes.length, 4);
    b.w.BKShelf.setFavorite('city', false);
    assert.equal((await b.sync()).pushed, 1);
    assert.equal((await a.sync()).pulled, 1);
    assert.ok(!a.w.BKShelf.get('city').favorite);
    assert.equal((await a.sync()).pushed, 0);
});

test('恢复旧备份后阅读时间相同：缺失的书签不能当作删除，明确删除仍应传播', async t => {
    const dav = server();
    const a = realDevice(t, dav, ['city']), b = realDevice(t, dav, ['city']);
    const key = 'bk_pdf_bm:city';
    const bookmark = { page: 7, timestamp: 20, title: '已发布' };
    a.w.BKShelf.add('city');
    a.w.localStorage.setItem('bk_lastread_ts:city', '100');
    a.w.localStorage.setItem(key, JSON.stringify([bookmark]));
    assert.equal((await a.sync()).pushed, 1);
    a.w.localStorage.removeItem(key);
    a.w.BKShelf.updateRating('city', 4);
    assert.equal((await a.sync()).pushed, 1);
    assert.equal((await b.sync()).pulled, 1);
    assert.equal(b.w.BKShelf.get('city').rating, 4);
    assert.deepEqual(JSON.parse(b.w.localStorage.getItem(key)), [bookmark]);
    assert.deepEqual(JSON.parse(a.w.localStorage.getItem(key)), [bookmark]);
    a.w.localStorage.setItem(key, '[]');
    a.w.BK.SyncData.recordDeletion('city', 'pdfBookmarks', 7, bookmark);
    assert.equal((await a.sync()).pushed, 1);
    assert.equal((await b.sync()).pulled, 1);
    assert.deepEqual(JSON.parse(b.w.localStorage.getItem(key)), []);
    assert.equal((await b.sync()).pushed, 0);
});

test('无版本笔记与同时间不同进度不反复覆盖；同步其它字段时不顺带改写已发布值', async t => {
    const dav = server();
    const a = realDevice(t, dav, ['city']), b = realDevice(t, dav, ['city']);
    for (const [dev, note, progress] of [[a, '已发布', '5'], [b, '旧设备笔记', '2']]) {
        dev.w.BKShelf.mergeSynced('city', { bookId: 'city', note });
        dev.w.localStorage.setItem('bk_progress:city', progress);
        dev.w.localStorage.setItem('bk_scroll:city/1', progress);
        dev.w.localStorage.setItem('bk_lastread_ts:city', '100');
    }
    assert.equal((await a.sync()).pushed, 1);
    assert.equal((await b.sync()).pushed, 0);
    assert.equal(b.w.BKShelf.get('city').note, '旧设备笔记');
    b.w.BKShelf.updateRating('city', 5);
    assert.equal((await b.sync()).pushed, 1);
    for (let i = 0; i < 3; i++) {
        assert.equal((await a.sync()).pushed, 0);
        assert.equal((await b.sync()).pushed, 0);
    }
    assert.equal(a.w.BKShelf.get('city').rating, 5);
    assert.equal(dav.writes.length, 4);
    const packet = await JSZip.loadAsync(dav.files.get(base + dav.current().books.city.file).data);
    assert.equal(JSON.parse(await packet.file('shelf.json').async('string'))[0].note, '已发布');
    const data = JSON.parse(await packet.file('books/city/userdata.json').async('string'));
    assert.equal(data.progress, '5');
    assert.equal(data.scroll[1], '5');
    b.w.BKShelf.updateNote('city', '明确修改');
    assert.equal((await b.sync()).pushed, 1);
    await a.sync();
    assert.equal(a.w.BKShelf.get('city').note, '明确修改');
});

test('旧端 data 包实测：当前设备无原书也能迁移；脱去旧正文和其它书架信息后再发布', async t => {
    const dav = server();
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ version: 4, mode: 'data' }));
    zip.file('shelf.json', JSON.stringify([{ bookId: 'city' }, { bookId: 'other', note: '别的书' }]));
    zip.file('books/city/book.json', JSON.stringify({ id: 'city', chapters: [{ content: '正文' }] }));
    zip.file('books/city/userdata.json', JSON.stringify({ progress: '3', lastReadTs: '12' }));
    const legacy = await zip.generateAsync({ type: 'uint8array' });
    dav.seed(base + 'manifest.json', JSON.stringify({ version: 1, books: { city: { ts: 12, size: legacy.length } } }));
    dav.seed(base + 'city.zip', legacy);
    const a = realDevice(t, dav);
    const first = await a.sync();
    assert.equal(first.errors.length, 0, JSON.stringify(first.errors));
    assert.equal(first.skipped, 1);
    const rec = dav.current().books.city;
    assert.match(rec.signature, /^[a-f0-9]{64}$/);
    const safe = await JSZip.loadAsync(dav.files.get(base + rec.file).data);
    assert.deepEqual(JSON.parse(await safe.file('shelf.json').async('string')), [{ bookId: 'city' }]);
    assert.equal(JSON.parse(await safe.file('books/city/book.json').async('string')).chapters, undefined);
    const b = realDevice(t, dav, ['city']);
    assert.equal((await b.sync()).pulled, 1);
    assert.equal(b.w.localStorage.getItem('bk_progress:city'), '3');
    await b.sync();
    assert.equal(dav.writes.length, 2);
});
