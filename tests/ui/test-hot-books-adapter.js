'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

const DM_DIR = join(__dirname, '..', '..', 'src', 'static', 'js', 'data-manager');

function createHotEnv(cu) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/app/run/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  const mem = new Map();
  win.localforage = {
    createInstance() {
      return {
        getItem(k) { return Promise.resolve(mem.has(k) ? mem.get(k) : null); },
        setItem(k, v) { mem.set(k, v); return Promise.resolve(v); },
        removeItem(k) { mem.delete(k); return Promise.resolve(); },
        clear() { mem.clear(); return Promise.resolve(); },
        keys() { return Promise.resolve(Array.from(mem.keys())); },
      };
    },
  };
  win.fetch = () => Promise.resolve({ ok: false, status: 404, headers: { get() { return null; } } });
  win.__CX_HOT_CONTAINER__ = true;
  win.CXHotUpdate = { content: cu };
  ['dm-shared.js', 'dm-storage.js', 'dm-index.js', 'dm-download.js',
    'dm-book-ops.js', 'dm-update.js', 'dm-api.js', 'dm-pack-download.js']
    .forEach((f) => {
      const s = win.document.createElement('script');
      s.textContent = readFileSync(join(DM_DIR, f), 'utf8');
      win.document.body.appendChild(s);
    });
  return { win, mem, dom };
}

function makeCu(overrides) {
  const index = { version: 11, series: [{ id: 's1', name: 'S1' }], books: [{ id: 'b1', series: 's1', title: '书一' }] };
  const calls = { apply: 0, cancel: 0 };
  const cu = Object.assign({
    currentDataVersion: 'dv-hot-2',
    ready() { return Promise.resolve(); },
    check() {
      return Promise.resolve({
        namespace: 'books', dataVersion: 'dv-hot-2', needUpdate: true,
        toDownload: [{ path: 'zl-data/books/books-1-b1.json', sha256: 'aa', size: 1 }],
        manifest: { dataVersion: 'dv-hot-2' },
      });
    },
    readJson(path) {
      if (path === 'zl-data/books-index.json') return Promise.resolve(index);
      return Promise.reject(new Error('missing'));
    },
    apply() { calls.apply++; return Promise.resolve({ success: 1, failed: 0, errors: [] }); },
    cancel() { calls.cancel++; },
  }, overrides || {});
  return { cu, calls, index };
}

test('热更容器内 dm-update 走共享内容引擎，并在应用后清理旧正文缓存', async () => {
  const { cu, calls } = makeCu();
  const { win, mem, dom } = createHotEnv(cu);
  try {
    mem.set('zl_index', { version: 10, books: [{ id: 'old' }] });
    mem.set('zl_book:b1', { id: 'b1', title: '旧正文' });
    mem.set('zl_book:imported-x', { id: 'imported-x', title: '用户导入' });
    mem.set('zl_downloaded_ids', ['b1', 'imported-x']);

    const plan = await win.checkForUpdates({ auto: false });
    assert.equal(plan._hot, true);
    assert.equal(plan.dataVersion, 'dv-hot-2');
    assert.equal(plan.needUpdate, true);
    assert.equal(plan.index.books[0].id, 'b1');

    const result = await win.applyDataUpdate(plan, {});
    assert.equal(result.failed, 0);
    assert.equal(calls.apply, 1);
    assert.equal(win.BK_DATA_VERSION, 'dv-hot-2');
    assert.equal(mem.has('zl_book:b1'), false, '旧书城正文应被清理');
    assert.equal(mem.get('zl_book:imported-x').title, '用户导入', '导入书必须保留');
    assert.equal(mem.get('zl_index').version, 11, '索引应写入新内容');
    assert.equal(mem.get('zl_manifest').dataVersion, 'dv-hot-2');
  } finally { dom.window.close(); }
});

test('热更容器外仍走旧 release 链（checkForUpdates 返回非 _hot 计划）', async () => {
  const { cu } = makeCu();
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const win = dom.window;
  const mem = new Map();
  win.localforage = { createInstance() { return {
    getItem(k) { return Promise.resolve(mem.has(k) ? mem.get(k) : null); },
    setItem(k, v) { mem.set(k, v); return Promise.resolve(v); },
    removeItem(k) { mem.delete(k); return Promise.resolve(); },
    clear() { mem.clear(); return Promise.resolve(); },
    keys() { return Promise.resolve(Array.from(mem.keys())); },
  }; } };
  win.fetch = () => Promise.resolve({ ok: false, status: 404, headers: { get() { return null; } } });
  win.CXHotUpdate = { content: cu };
  ['dm-shared.js', 'dm-storage.js', 'dm-index.js', 'dm-download.js',
    'dm-book-ops.js', 'dm-update.js', 'dm-api.js', 'dm-pack-download.js']
    .forEach((f) => {
      const s = win.document.createElement('script');
      s.textContent = readFileSync(join(DM_DIR, f), 'utf8');
      win.document.body.appendChild(s);
    });
  try {
    assert.equal(win.__CX_HOT_CONTAINER__, undefined);
    assert.equal(typeof win.CXHotUpdate, 'object');
    // 非容器场景未启用热更适配，dm-update 会在网络失败时抛错
    await assert.rejects(() => win.checkForUpdates({ auto: false }));
  } finally { dom.window.close(); }
});

test('内容引擎后台更新事件清理旧正文并通知重绘', async () => {
  const { cu } = makeCu();
  const { win, mem, dom } = createHotEnv(cu);
  try {
    mem.set('zl_book:b1', { id: 'b1', title: '旧正文' });
    mem.set('zl_book:imported-x', { id: 'imported-x', title: '导入' });
    let fired = false;
    win.document.addEventListener('zl:index-updated', () => { fired = true; });
    win.document.dispatchEvent(new win.CustomEvent('cu:updated', {
      detail: { namespace: 'books', dataVersion: 'dv-hot-3' },
    }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(win.BK_DATA_VERSION, 'dv-hot-3');
    assert.equal(mem.has('zl_book:b1'), false);
    assert.equal(mem.get('zl_book:imported-x').title, '导入');
    assert.equal(fired, true);
  } finally { dom.window.close(); }
});

test('内容引擎网络不可用时回退到本地桶索引', async () => {
  const { cu } = makeCu({
    check() { return Promise.reject(new TypeError('network down')); },
    currentDataVersion: 'dv-local-1',
  });
  const { win, mem, dom } = createHotEnv(cu);
  try {
    mem.set('zl_manifest', { version: 9, dataVersion: 'dv-local-1' });
    const plan = await win.checkForUpdates({ auto: false });
    assert.equal(plan._hot, true);
    assert.equal(plan.dataVersion, 'dv-local-1');
    assert.equal(plan.needUpdate, false);
    assert.equal(plan.index.books[0].id, 'b1');
  } finally { dom.window.close(); }
});
