'use strict';

// 两个独立窗口运行真实的书架、书签、划线、PDF 存储层；只替换 IndexedDB 和书城索引。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInContext } = require('node:vm');
const { JSDOM } = require('jsdom');
const JSZip = require('jszip');

function device(t, cities = []) {
  const dom = new JSDOM('<body></body>', { url: 'https://localhost/#/city/1', runScripts: 'outside-only' });
  const win = dom.window;
  win.win = win;
  win.requestAnimationFrame = fn => fn();
  t.after(() => win.close());
  const db = {};
  function store(name) {
    if (!db[name]) {
      const data = new Map();
      db[name] = {
        getItem: async k => structuredClone(data.get(k) ?? null),
        setItem: async (k, value) => { data.set(k, structuredClone(value)); return value; },
        keys: async () => Array.from(data.keys()),
        removeItem: async k => data.delete(k),
        clear: async () => data.clear()
      };
    }
    return db[name];
  }
  win.JSZip = JSZip;
  win.localforage = { createInstance: ({ storeName }) => store(storeName) };
  win.DataManager = {
    getCachedIndex: () => ({ books: cities.map(id => ({ id })) }),
    getZlStore: () => store('zl-data')
  };
  win.ImportManager = {
    getImportStore: () => store('imported-data'), getPdfDataStore: () => store('imported-pdf-data')
  };
  for (const file of ['shelf', 'bookmark', 'note-summary', 'renderer/renderer-data', 'highlight/highlight-shared', 'highlight/highlight-core',
    'highlight/highlight-crud', 'renderer/pdf/pdf-state', 'mark-panel/adapters/epub-adapter',
    'sync/sync-shared', 'sync/book-convert', 'sync/sync-data-collect', 'sync/sync-core']) {
    runInContext(readFileSync(join(__dirname, '../src/static/js', file + '.js'), 'utf8'),
      dom.getInternalVMContext(), { filename: file + '.js' });
  }
  win.BKStorage.init();
  win.BKHighlight.restoreHighlights = () => Promise.resolve();
  return { win, store, ls: win.localStorage, shelf: win.BKShelf, sync: win.BK.SyncCore,
    marks: win.BKStorage, bm: win.BKBookmark, pdf: win.BKPdf._internal.state };
}

function book(id, format = 'md') {
  const item = format === 'pdf' ? { type: 'pdf_page', pageNumber: 1, pdfBookId: id }
    : { type: 'paragraph', text: '只应出现在完整包的正文' };
  return { id, title: '测试书', format, source: { type: 'webdav', remotePath: '/个人目录/' },
    chapters: [{ number: 1, title: '第一章', content: [item] }] };
}

async function makeZip(id, userData, options = {}) {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ version: 4, mode: options.mode || 'data' }));
  zip.file('shelf.json', JSON.stringify(options.shelf || [{ bookId: id }]));
  zip.file(`books/${id}/book.json`, JSON.stringify(options.book || { id }));
  zip.file(`books/${id}/userdata.json`, JSON.stringify(userData));
  return zip.generateAsync({ type: 'uint8array' });
}

test('仅数据包隔离选书、正文和来源；完整 Markdown 确实写出正文', async t => {
  const a = device(t, ['city']);
  a.shelf.add('city');
  a.shelf.add('other', { note: '不应泄漏' });
  await a.store('zl-data').setItem('zl_book:city', book('city'));
  const zip = await JSZip.loadAsync(await a.sync.generateZipBytes('data', { bookIds: ['city'] }));
  const metadata = JSON.parse(await zip.file('books/city/book.json').async('string'));
  assert.equal(metadata.title, '测试书');
  assert.equal(metadata.chapters, undefined);
  assert.equal(metadata.source, undefined);
  assert.equal(JSON.parse(await zip.file('shelf.json').async('string')).length, 1);
  const full = await JSZip.loadAsync(await a.sync.generateZipBytes('full', { bookIds: ['city'] }));
  assert.match(await full.file('books/city/book.md').async('string'), /只应出现在完整包的正文/);
});

test('快照固定书签、进度、书架与打包内容，单书同步限制作用域', async t => {
  const a = device(t, ['city']);
  a.shelf.add('city', { note: '原书架笔记' });
  a.shelf.add('other');
  const bm = await a.bm.add({ path: 'city/1', bookId: 'city', note: '原书签笔记', silent: true });
  a.ls.setItem('bk_progress:city', '1');
  const snapshots = await a.sync.collectBookSnapshots();
  await a.bm.updateNote(bm.id, '新笔记');
  a.ls.setItem('bk_progress:city', '2');
  a.shelf.updateNote('city', '新笔记');
  a.marks.getAllPages = () => { throw Error('打包不能重新读取划线'); };
  const bytes = await a.sync.generateZipBytes('data', { bookIds: ['city'], snapshots });
  const b = device(t, ['city']);
  assert.equal((await b.sync.importFromZip(bytes, { expectedBookId: 'city' })).success, 1);
  assert.equal((await b.bm.getAll())[0].note, '原书签笔记');
  assert.equal(b.ls.getItem('bk_progress:city'), '1');
  assert.equal(b.shelf.get('city').note, '原书架笔记');
  assert.equal(b.shelf.get('other'), null);
  await assert.rejects(a.sync.generateZipBytes('data', { bookIds: ['missing'], snapshots }));
});

test('导出前验证快照，不上传无法解析的本地数据，不改写 v4 的 PDF JSON 字符串', async t => {
  const a = device(t, ['city']);
  a.shelf.add('city');
  a.ls.setItem('bk_pdf_bm:city', '{');
  await assert.rejects(a.sync.generateZipBytes('data'));
  a.ls.setItem('bk_pdf_bm:city', '[{"page":1}]');
  const snapshots = await a.sync.collectBookSnapshots();
  const data = snapshots.city.userData;
  const zip = await JSZip.loadAsync(await a.sync.generateZipBytes('data', { snapshots }));
  assert.equal(data.pdfBookmarks, '[{"page":1}]');
  assert.equal(JSON.parse(await zip.file('books/city/userdata.json').async('string')).pdfBookmarks, data.pdfBookmarks);
  data.scroll = { 1: 'NaN' };
  await assert.rejects(a.sync.generateZipBytes('data', { snapshots }));
  data.scroll = {};
  data.bookmarks.push({ id: 'cross', bookId: 'other', path: 'other/1' });
  await assert.rejects(a.sync.generateZipBytes('data', { snapshots }));
});

test('完整包首次映射后双向按同一逻辑 ID 同步，不重复建书；路径、顺序和日期保留', async t => {
  const id = 'imported-中文';
  const a = device(t), b = device(t);
  a.shelf.add(id, { addedAt: '2022-02-03', addedAtTs: 123 });
  a.shelf.setFavorite(id, true);
  a.shelf.setPinned(id, true);
  a.shelf.markRead(id, { completedAt: '2022-02-05' });
  const bm = await a.bm.add({ path: id + '/1', bookId: id, note: '原', silent: true });
  await a.marks.setPage('/' + id + '/1', [{ id: 'h', text: '原' }]);
  await a.store('imported-data').setItem('imported_book:' + id, book(id));
  const bytes = await a.sync.generateZipBytes('full');
  assert.equal((await b.sync.importFromZip(bytes)).success, 1);
  const localId = b.shelf.all()[0].bookId;
  assert.notEqual(localId, id);
  assert.equal((await b.bm.getAll())[0].path, localId + '/1');
  assert.deepEqual({ ...b.shelf.get(localId), bookId: id }, { ...a.shelf.get(id) });
  await b.sync.importFromZip(bytes);
  assert.equal(b.shelf.all().length, 1);
  b.ls.setItem('bk_progress:' + localId, '3');
  b.ls.setItem('bk_lastread_ts:' + localId, '3000');
  await b.bm.updateNote(bm.id, '回传');
  assert.deepEqual(Object.keys(await b.sync.collectBookSnapshots([id])), [id]);
  const back = await b.sync.generateZipBytes('data', { bookIds: [id] });
  assert.equal((await a.sync.importFromZip(back, { expectedBookId: id })).success, 1);
  assert.equal(a.ls.getItem('bk_progress:' + id), '3');
  assert.equal((await a.bm.getAll())[0].path, id + '/1');
  assert.equal((await a.bm.getAll())[0].note, '回传');
  a.ls.setItem('bk_progress:' + id, '5');
  a.ls.setItem('bk_lastread_ts:' + id, '5000');
  assert.equal((await b.sync.importFromZip(await a.sync.generateZipBytes('data'))).success, 1);
  assert.equal(b.ls.getItem('bk_progress:' + localId), '5');
  assert.equal(b.ls.getItem('bk_progress:' + id), null);
  assert.equal((await b.marks.getPage('/' + localId + '/1')).length, 1);
});

test('PDF 书签没有 id：按页去重并刷新已打开缓存，旧进度及旧批注不回退', async t => {
  const a = device(t, ['city']);
  a.pdf.addBookmark('city', 2, '本地');
  a.pdf.addBookmark('city', 3, '保留');
  const hl = a.pdf.addHighlight('city', { page: 1, note: '本地' });
  a.ls.setItem('bk_lastread_ts:city', '500');
  a.pdf.saveReadingPosition('city', 6);
  const bytes = await makeZip('city', { lastReadTs: '300', pdfPos: '1',
    pdfBookmarks: JSON.stringify([{ page: 2, title: '旧', timestamp: 100 }, { page: 4, timestamp: 200 }]),
    pdfHighlights: JSON.stringify([{ id: hl, timestamp: 1, note: '旧' }, { id: 'extra', timestamp: 2 }]) });
  assert.equal((await a.sync.importFromZip(bytes)).success, 1);
  assert.deepEqual(JSON.parse(a.ls.getItem('bk_pdf_bm:city')).map(b => b.page).sort(), [2, 3, 4]);
  assert.equal(a.pdf.bookmarks('city').find(b => b.page === 2).title, '本地');
  assert.equal(a.pdf.bookmarks('city').length, 3);
  assert.equal(a.pdf.highlights('city').find(h => h.id === hl).note, '本地');
  assert.equal(a.pdf.highlights('city').length, 2);
  assert.equal(a.pdf.restoreReadingPosition('city'), 6);
});

test('旧 ZIP 不覆盖已有编辑，章内滚动更新时清理本次会话旧位置', async t => {
  const a = device(t, ['city']);
  const bm = await a.bm.add({ path: 'city/1', bookId: 'city', note: '新', silent: true });
  await a.marks.setPage('/city/1', [{ id: 'h', timestamp: 1, updatedAt: 900, note: '新' }]);
  a.win.sessionStorage.setItem('bk_tmp_scroll:city/1', '11');
  const bytes = await makeZip('city', { scroll: { 1: '222' }, lastReadTs: '1000',
    bookmarks: [{ ...bm, timestamp: 1, note: '旧' }], highlights: [
      { key: '/city/1', highlights: [{ id: 'h', timestamp: 1, updatedAt: 500, note: '旧' }] }] });
  assert.equal((await a.sync.importFromZip(bytes)).success, 1);
  assert.equal((await a.bm.getAll())[0].note, '新');
  assert.equal((await a.marks.getPage('/city/1'))[0].note, '新');
  assert.equal(a.ls.getItem('bk_scroll:city/1'), '222');
  assert.notEqual(a.win.sessionStorage.getItem('bk_tmp_scroll:city/1'), '11');
});

test('单书 data 只允许同书数据，拒绝目录、元数据、书签、划线串书；旧包附带多余书架条目不入架', async t => {
  const a = device(t, ['city', 'other']);
  const opts = { expectedBookId: 'city' };
  for (const bytes of [await makeZip('other', {}), await makeZip('city', {}, { book: { id: 'other' } }),
    await makeZip('city', {}, { mode: 'full', book: book('city') }),
    await makeZip('city', { bookmarks: [{ id: 'x', bookId: 'other', path: 'other/1' }] }),
    await makeZip('city', { highlights: [{ key: '/other/1', highlights: [{ id: 'x' }] }] })]) {
    const result = await a.sync.importFromZip(bytes, opts).catch(() => ({ failed: 1 }));
    assert.equal(result.failed, 1);
  }
  assert.equal(a.shelf.all().length, 0);
  assert.equal((await a.bm.getAll()).length, 0);
  assert.equal((await a.marks.getPage('/other/1')).length, 0);
  const legacy = await makeZip('city', { progress: '3' }, { shelf: [{ bookId: 'city' }, { bookId: 'other' }] });
  assert.equal((await a.sync.importFromZip(legacy, opts)).success, 1);
  assert.equal(a.shelf.get('other'), null);
  a.ls.setItem('bk_purged:city', '1');
  assert.equal((await a.sync.importFromZip(legacy, opts)).skipped, 1);
});

test('完整 PDF 二进制和目录往返；缺失或写入失败不得留下幽灵书、误报成功', async t => {
  const id = 'imported-pdf';
  const a = device(t), b = device(t);
  a.shelf.add(id);
  await a.store('imported-data').setItem('imported_book:' + id, book(id, 'pdf'));
  await a.store('imported-data').setItem('pdf-outline:' + id, [{ title: '目录', page: 1 }]);
  await assert.rejects(a.sync.generateZipBytes('full'), /PDF/);
  const pdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);
  await a.store('imported-pdf-data').setItem('pdf:' + id, pdf.buffer);
  const bytes = await a.sync.generateZipBytes('full');
  const failure = await b.sync.importFromZip(bytes, { pdfStore: { setItem: async () => { throw Error('磁盘已满'); } } });
  assert.equal(failure.failed, 1);
  assert.equal(failure.success, 0);
  assert.equal(b.shelf.all().length, 0);
  assert.equal(await b.store('imported-data').getItem('imported_ids'), null);
  assert.equal((await b.sync.importFromZip(bytes)).success, 1);
  const localId = b.shelf.all()[0].bookId;
  assert.deepEqual(new Uint8Array(await b.store('imported-pdf-data').getItem('pdf:' + localId)), pdf);
  assert.equal((await b.pdf.ensureOutlineLoad(localId))[0].title, '目录');
});

test('WebDAV 旧包迁移：即使本地缺书或主动移除也要校验并隔离原始单书快照', async t => {
  const a = device(t, ['city']);
  const userData = { pdfBookmarks: '[{"page":1}]', pdfHighlights: '[]', lastReadTs: '20' };
  a.ls.setItem('bk_purged:city', '1');
  for (const id of ['city', 'imported-missing']) {
    const opts = { expectedBookId: id, includeSnapshot: true };
    const result = await a.sync.importFromZip(await makeZip(id, userData, {
      book: book(id, 'pdf'), shelf: [{ bookId: id }, { bookId: 'other' }]
    }), opts);
    assert.equal(result.skipped, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot)), { shelf: { bookId: id }, userData });
    assert.equal(a.ls.getItem('bk_lastread_ts:' + id), null);
    const bytes = await a.sync.generateZipBytes('data', { bookIds: [id], snapshots: { [id]: result.snapshot } });
    const zip = await JSZip.loadAsync(bytes);
    assert.deepEqual(JSON.parse(await zip.file('shelf.json').async('string')), [{ bookId: id }]);
    assert.equal(JSON.parse(await zip.file(`books/${id}/book.json`).async('string')).chapters, undefined);
    const invalid = await a.sync.importFromZip(await makeZip(id, { pdfBookmarks: '{' }), opts);
    assert.equal(invalid.failed, 1);
    assert.equal(invalid.snapshot, undefined);
  }
});

test('无效数据必须先拒绝，再谈合并：不能写入墓碑、覆盖书签或推进时间', async t => {
  const a = device(t, ['city']);
  const bm = await a.bm.add({ bookId: 'city', path: 'city/1', silent: true });
  const tombstones = { bookmarks: { [bm.id]: Date.now() + 1000 } };
  for (const payload of [{ highlights: [{ key: '/city/1', highlights: {} }] }, { pdfPos: 'NaN' },
    { scroll: { 'other/1': '12' } }, { bookmarks: [null] }, { lastReadTs: 'Infinity' }]) {
    const result = await a.sync.importFromZip(await makeZip('city', { tombstones, ...payload }));
    assert.equal(result.failed, 1);
    assert.equal(a.ls.getItem('bk_sync_deleted:city'), null);
    assert.equal(a.ls.getItem('bk_lastread_ts:city'), null);
    assert.equal((await a.bm.getAll()).length, 1);
  }
});

test('同时从两条同步通道导入不能互相覆盖书签库和 ID 映射', async t => {
  const a = device(t);
  const zip = await makeZip('imported-first', { bookmarks: [{ id: 'one', path: 'imported-first/1' }] },
    { book: book('imported-first'), mode: 'full' });
  const second = await makeZip('imported-next', { bookmarks: [{ id: 'two', path: 'imported-next/1' }] },
    { book: book('imported-next'), mode: 'full' });
  const store = a.store('imported-data');
  const get = store.getItem;
  store.getItem = async k => {
    const result = await get(k);
    if (k === 'sync_book_ids' || k === 'imported_ids') await new Promise(resolve => setImmediate(resolve));
    return result;
  };
  const results = await Promise.all([a.sync.importFromZip(zip), a.sync.importFromZip(second)]);
  assert.ok(results.every(r => r.success === 1));
  assert.deepEqual(Object.keys(await a.sync.collectBookSnapshots()).sort(), ['imported-first', 'imported-next']);
  assert.equal((await a.bm.getAll()).length, 2);
});

test('本地新增书签不得裁掉同步来的其他书签', async t => {
  const a = device(t, ['city']);
  const bookmarks = Array.from({ length: 100 }, (_, i) => ({ id: String(i), bookId: 'city', timestamp: i + 1 }));
  await a.sync.importFromZip(await makeZip('city', { bookmarks }));
  await a.bm.add({ bookId: 'other', path: 'other/1', silent: true });
  assert.equal((await a.bm.getAll()).length, 101);
  assert.equal((await a.sync.collectBookSnapshots()).city.userData.bookmarks.length, 100);
});

test('首屏书签读取失败时禁止用降级空数组覆盖已同步的书签库', async t => {
  const a = device(t, ['city']);
  const store = a.store('bookmarks');
  await store.setItem('bk_bookmarks', [{ id: 'old', bookId: 'city', path: 'city/1' }]);
  const get = store.getItem;
  store.getItem = async () => { throw Error('读取失败'); };
  await assert.rejects(a.bm.add({ bookId: 'city', path: 'city/2', silent: true }), /读取失败/);
  store.getItem = get;
  assert.equal((await a.bm.getAll(true))[0].id, 'old');
});

test('同毫秒的不同非空批注和书签标题，交换包后两端必须收敛', async t => {
  const a = device(t, ['city']), b = device(t, ['city']);
  for (const [device, note] of [[a, '甲'], [b, '乙']]) {
    device.shelf.add('city');
    await device.marks.setPage('/city/1', [{ id: 'h', timestamp: 1, updatedAt: 12, note }]);
    device.ls.setItem('bk_pdf_bm:city', JSON.stringify([{ page: 2, timestamp: 12, title: note }]));
  }
  const zipA = await a.sync.generateZipBytes('data'), zipB = await b.sync.generateZipBytes('data');
  await a.sync.importFromZip(zipB);
  await b.sync.importFromZip(zipA);
  assert.equal((await a.marks.getPage('/city/1'))[0].note, (await b.marks.getPage('/city/1'))[0].note);
  assert.equal(a.pdf.bookmarks('city')[0].title, b.pdf.bookmarks('city')[0].title);
});

test('书架笔记的同步接口编辑和删除后，汇总列表与导出数据一致', async t => {
  const a = device(t, ['city']), b = device(t, ['city']);
  a.shelf.add('city', { note: '最初' });
  await b.sync.importFromZip(await a.sync.generateZipBytes('data'));
  const summary = a.win.BKNoteSummary;
  const item = { type: 'shelf', source: '书名', id: 'shelf:city', bookId: 'city', text: '最初' };
  summary._notes = [item];
  let closed = 0;
  const mask = a.win.document.createElement('div');
  const dlg = { mask, close: () => { closed++; } };
  a.win.BK.openDialog = ({ html }) => { mask.innerHTML = html; return dlg; };
  a.win.confirm = () => true;
  summary._editShelfNote(item);
  mask.querySelector('textarea').value = '编辑';
  mask.querySelector('[data-action="save"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(summary._notes[0].text, '编辑');
  assert.equal(closed, 1);
  await b.sync.importFromZip(await a.sync.generateZipBytes('data'));
  assert.equal(b.shelf.get('city').note, '编辑');
  summary._deleteItemNote(item, dlg);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(summary._notes.length, 0);
  assert.equal(closed, 2);
  await b.sync.importFromZip(await a.sync.generateZipBytes('data'));
  assert.equal(b.shelf.get('city').note, null);
});

test('同一章继续滚动：只有用户实际移动才更新同步时间，恢复和同步后退出不得写回旧位置', async t => {
  const a = device(t, ['city']);
  const { win, ls } = a;
  win.document.body.classList.add('bk-reading-page');
  const page = win.document.createElement('div');
  page.id = 'carouselPageCurr';
  win.document.body.appendChild(page);
  ls.setItem('bk_scroll:city/1', '300');
  ls.setItem('bk_lastread_ts:city', '123');
  win.startScrollTracking('city/1');
  win.saveScrollPosition();
  assert.equal(ls.getItem('bk_scroll:city/1'), '300', '渲染开始时不把恢复位置重置为零');
  page.scrollTop = 300;
  page.dispatchEvent(new win.Event('scroll'));
  win.saveScrollPosition();
  assert.equal(ls.getItem('bk_lastread_ts:city'), '123');
  page.dispatchEvent(new win.Event('wheel', { bubbles: true }));
  page.scrollTop = 450;
  page.dispatchEvent(new win.Event('scroll'));
  win.saveScrollPosition();
  const ts = Number(ls.getItem('bk_lastread_ts:city'));
  assert.ok(ts > 123);
  assert.equal(ls.getItem('bk_scroll:city/1'), '450');
  await a.sync.importFromZip(await makeZip('city', { lastReadTs: ts + 1, scroll: { 1: '900' } }));
  const back = win.document.createElement('button');
  win.document.body.appendChild(back);
  back.click();
  win.stopScrollTracking();
  assert.equal(ls.getItem('bk_scroll:city/1'), '900');
  assert.equal(Number(ls.getItem('bk_lastread_ts:city')), ts + 1);
  assert.equal(win._getRememberedScroll('city/1'), 900);
});

test('PDF 继续翻页推进同步时间，打开时的位置恢复或重复写同一页不推进时间', t => {
  const a = device(t, ['city']);
  const { win, ls, pdf } = a;
  ls.setItem('bk_pdf_pos:city', '6');
  ls.setItem('bk_lastread_ts:city', '300');
  pdf.setCurrentBookId('city');
  pdf.saveReadingPosition('city', 1);
  assert.equal(pdf.restoreReadingPosition('city'), 6, '首次视口探测时不覆盖尚未恢复的位置');
  pdf.saveReadingPosition('city', 6);
  assert.equal(ls.getItem('bk_lastread_ts:city'), '300');
  win.document.dispatchEvent(new win.Event('wheel', { bubbles: true }));
  pdf.setCurrentPage(7);
  pdf.saveReadingPosition('city', 7);
  const ts = ls.getItem('bk_lastread_ts:city');
  assert.ok(Number(ts) > 300);
  assert.equal(pdf.restoreReadingPosition('city'), 7);
  pdf.saveReadingPosition('city', 7);
  assert.equal(ls.getItem('bk_lastread_ts:city'), ts);
});

test('多书部分失败：失败项不入架、不计成功，其他书继续，书签/划线严格读写可重试', async t => {
  const a = device(t, ['city', 'other']), b = device(t, ['city', 'other']);
  a.shelf.add('city'); a.shelf.add('other');
  await a.bm.add({ bookId: 'city', path: 'city/1', silent: true });
  await a.marks.setPage('/city/1', [{ id: 'h', note: '笔记' }]);
  const bytes = await a.sync.generateZipBytes('data');
  for (const [name, method] of [['bookmarks', 'getItem'], ['bookmarks', 'setItem'], ['highlights', 'setItem']]) {
    const storage = b.store(name), orig = storage[method];
    storage[method] = async () => { throw Error('读写失败'); };
    const result = await b.sync.importFromZip(bytes);
    assert.equal(result.failed, 1, name + ':' + method);
    assert.equal(result.success, 1);
    assert.equal(result.errors[0].id, 'city');
    assert.equal(b.shelf.get('city'), null);
    assert.ok(b.shelf.get('other'));
    storage[method] = orig;
  }
  assert.equal((await b.sync.importFromZip(bytes)).success, 2);
  assert.equal((await b.bm.getAll()).length, 1);
  b.store('highlights').getItem = async () => { throw Error('读取失败'); };
  await assert.rejects(b.sync.generateZipBytes('data'), /读取失败/);
  assert.equal((await b.marks.getPage('/city/1')).length, 0, '普通 UI 仍允许降级');
});

test('明确删除的 EPUB/PDF 书签、划线不被旧包复活；其它书同 id 不受影响，撤销删除可同步', async t => {
  const a = device(t, ['city']), b = device(t, ['city']);
  a.shelf.add('city');
  const bm = await a.bm.add({ bookId: 'city', path: 'city/1', silent: true });
  await a.marks.setPage('/city/1', [{ id: 'h', timestamp: 1 }]);
  a.pdf.addBookmark('city', 2);
  const hl = { page: 1, color: 'red', rects: [{}] };
  a.pdf.addHighlight('city', hl);
  const before = await a.sync.generateZipBytes('data');
  assert.equal((await b.sync.importFromZip(before)).success, 1);
  await b.marks.setPage('/other/1', [{ id: 'h', timestamp: 1 }]);
  await a.bm.remove(bm.id);
  a.win.BKHighlight.highlights = await a.marks.getPage('/city/1');
  a.win.BKHighlight.removeHighlight('h');
  await a.win.BKHighlight._waitForSaves('/city/1');
  a.pdf.removeBookmark('city', 2);
  a.pdf.removeHighlight('city', hl.id);
  const after = await a.sync.generateZipBytes('data');
  assert.equal((await b.sync.importFromZip(after)).success, 1);
  for (const d of [a, b]) {
    assert.equal((await d.sync.importFromZip(before)).success, 1);
    assert.equal((await d.bm.getAll()).length, 0);
    assert.equal((await d.marks.getPage('/city/1')).length, 0);
    assert.equal(d.pdf.bookmarks('city').length, 0);
    assert.equal(d.pdf.highlights('city').length, 0);
  }
  assert.equal((await b.marks.getPage('/other/1')).length, 1);
  assert.equal(a.pdf.restoreHighlight('city', hl), true);
  a.pdf.addBookmark('city', 2, '恢复');
  await b.sync.importFromZip(await a.sync.generateZipBytes('data'));
  assert.equal(b.pdf.highlights('city')[0].id, hl.id);
  assert.equal(b.pdf.bookmarks('city')[0].title, '恢复');
});

test('慢时钟设备也能编辑、删除已同步标记，面板删除不能串书', async t => {
  const a = device(t, ['city']), b = device(t, ['city']);
  a.win.Date.now = () => 2000;
  b.win.Date.now = () => 1000;
  a.shelf.add('city');
  const bm = await a.bm.add({ bookId: 'city', path: 'city/1', silent: true });
  a.pdf.addBookmark('city', 6);
  const id = a.pdf.addHighlight('city', { page: 1, note: '原' });
  await a.marks.setPage('/city/1', [{ id: 'h', timestamp: 2000, note: '原' }]);
  await b.sync.importFromZip(await a.sync.generateZipBytes('data'));
  await b.bm.updateNote(bm.id, '新');
  b.pdf.setBookmarkTitle('city', 6, '新');
  b.pdf.setHighlightNote('city', id, '新');
  b.win.BKHighlight.highlights = await b.marks.getPage('/city/1');
  b.win.BKHighlight.saveNote('h', '新');
  await b.win.BKHighlight._waitForSaves('/city/1');
  await a.sync.importFromZip(await b.sync.generateZipBytes('data'));
  assert.equal((await a.bm.getAll())[0].note, '新');
  assert.equal(a.pdf.bookmarks('city')[0].title, '新');
  assert.equal(a.pdf.highlights('city')[0].note, '新');
  assert.equal((await a.marks.getPage('/city/1'))[0].note, '新');
  await b.marks.setPage('/other/1', [{ id: 'h', timestamp: 1 }]);
  b.win.__bkCurrentPath = 'city/1';
  await b.win.BK.MarkPanelAdapters.EpubAdapter.mark.remove('h');
  assert.equal((await b.marks.getPage('/other/1')).length, 1);
  await b.bm.remove(bm.id);
  b.pdf.removeBookmark('city', 6);
  b.pdf.removeHighlight('city', id);
  await a.sync.importFromZip(await b.sync.generateZipBytes('data'));
  assert.equal((await a.bm.getAll()).length, 0);
  assert.equal(a.pdf.bookmarks('city').length, 0);
  assert.equal(a.pdf.highlights('city').length, 0);
  assert.equal((await a.marks.getPage('/city/1')).length, 0);
});
