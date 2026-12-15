'use strict';
/**
 * Content-addressed update engine regression tests (node:test + JSDOM).
 *
 * Covers the contract between build_manifest.py and dm-update.js:
 *  - release -> manifest -> index hash chain verification
 *  - per-book hash comparison only re-downloads changed downloaded books
 *  - removed books are reported as orphans and never deleted
 *  - a bad/mismatched download never replaces the previous body or metadata
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = join(__dirname, '..', '..');
const DM_DIR = join(ROOT, 'src', 'static', 'js', 'data-manager');

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const jsonBuf = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');

function runAsScript(win, code, label) {
  const s = win.document.createElement('script');
  s.textContent = code;
  win.document.body.appendChild(s);
  if (label && !label.ok(win)) throw new Error('脚本未生效: ' + label.name);
}

function buildFixtures(opts) {
  opts = opts || {};
  const raw = {
    b1: jsonBuf({ id: 'b1', title: '书一', chapters: [{ title: '章1', content: '内容1' }] }),
    b2: jsonBuf({ id: 'b2', title: '书二', chapters: [{ title: '章2', content: '内容2' }] }),
  };
  const indexBytes = jsonBuf({
    version: 10,
    series: [{ id: 's1', name: '系列一' }],
    books: [
      { id: 'b1', series: 's1', title: '书一' },
      { id: 'b2', series: 's1', title: '书二' },
    ],
  });
  const shardBooks = [
    { id: 'b1', file: 's1/b1.json', sha256: sha(raw.b1), size: raw.b1.length },
    { id: 'b2', file: 's1/b2.json', sha256: sha(raw.b2), size: raw.b2.length },
  ].filter((entry) => entry.id !== opts.omitShardBook);
  const shardBytes = jsonBuf({ schema: 1, series: 's1', books: shardBooks });
  const manifest = {
    schema: 2,
    version: 100,
    dataVersion: 'dv-test-1',
    index: { file: 'books-index.json', sha256: sha(indexBytes), size: indexBytes.length },
    shards: opts.noShards ? [] : [
      {
        series: 's1', file: 'manifests/s1.json',
        sha256: sha(shardBytes), size: shardBytes.length, bookCount: shardBooks.length,
      },
    ],
    packs: null,
  };
  const manifestBytes = jsonBuf(manifest);
  const releaseBytes = jsonBuf({
    schema: 1,
    dataVersion: manifest.dataVersion,
    manifest: {
      file: 'zl-data/manifest.json',
      sha256: sha(manifestBytes),
      size: manifestBytes.length,
    },
  });
  const files = {
    'books-index.json': indexBytes,
    'manifests/s1.json': shardBytes,
    's1/b1.json': raw.b1,
    's1/b2.json': raw.b2,
    'packs/manifest.json': jsonBuf({
      packs: [{
        id: 's1',
        files: ['books-part1.zip'],
        totalSize: 10,
        parts: [{ file: 'books-part1.zip', sha256: sha('zip'), size: 3 }],
      }],
    }),
  };
  return { files, releaseBytes, manifestBytes, raw, releaseStatus: opts.releaseStatus };
}

function createEnv(fixtures) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/',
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

  function response(bytes, contentType) {
    const view = win.Uint8Array.from(Array.from(bytes));
    return {
      ok: true,
      status: 200,
      headers: {
        get(name) {
          const n = String(name).toLowerCase();
          if (n === 'content-type') return contentType || 'application/json';
          if (n === 'content-length') return String(bytes.length);
          return null;
        },
      },
      arrayBuffer() { return Promise.resolve(view.buffer); },
      json() { return Promise.resolve(JSON.parse(Buffer.from(bytes).toString('utf8'))); },
    };
  }

  win.fetch = function (url) {
    const path = String(url).split('?')[0];
    if (path.endsWith('/release.json') || path === './release.json' || path === './zl-data/release.json') {
      if (fixtures.releaseStatus === 'network') {
        return Promise.reject(new TypeError('network down'));
      }
      if (fixtures.releaseStatus === 404) {
        return Promise.resolve({ ok: false, status: 404, headers: { get() { return null; } } });
      }
      return Promise.resolve(response(fixtures.releaseBytes));
    }
    if (path.endsWith('/packs/manifest.json') || path === 'packs/manifest.json') {
      return Promise.resolve(response(fixtures.files['packs/manifest.json']));
    }
    if (path.endsWith('/manifest.json') || path === './zl-data/manifest.json') {
      return Promise.resolve(response(fixtures.manifestBytes));
    }
    for (const key of Object.keys(fixtures.files)) {
      if (path.endsWith('/' + key) || path === key || path === './zl-data/' + key) {
        return Promise.resolve(response(fixtures.files[key]));
      }
    }
    return Promise.resolve({ ok: false, status: 404, headers: { get() { return null; } } });
  };

  ['dm-shared.js', 'dm-storage.js', 'dm-index.js', 'dm-download.js',
    'dm-book-ops.js', 'dm-update.js', 'dm-api.js', 'dm-pack-download.js']
    .forEach((f) => runAsScript(win, readFileSync(join(DM_DIR, f), 'utf8')));
  runAsScript(win, '', { name: 'window.DataManager', ok: (w) => !!w.DataManager });
  return { win, mem, dom };
}

function metaFor(fixtures, id) {
  const raw = fixtures.raw[id];
  return {
    bookId: id, series: 's1', file: 's1/' + id + '.json',
    sha256: sha(raw), size: raw.length, dataVersion: 'dv-test-1',
  };
}

describe('dm-update：哈希链与增量计划', () => {
  test('只对内容变化的已下载书籍生成下载计划，removed 书籍不删除', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b1', 'b2', 'gone', 'imported-x']);
      mem.set('zl_meta:b1', metaFor(fixtures, 'b1'));
      mem.set('zl_meta:b2', { bookId: 'b2', sha256: 'old-hash', size: 1 });
      mem.set('zl_book:gone', { id: 'gone', chapters: [] });

      const plan = await win.checkForUpdates({ auto: false });
      assert.deepEqual(Array.from(plan.toDownload, (x) => x.bookId), ['b2']);
      assert.equal(plan.upToDate, 1);
      assert.deepEqual(Array.from(plan.orphans, (x) => x.bookId), ['gone']);
      assert.equal(plan.needUpdate, true);
      assert.equal(mem.has('zl_book:gone'), true, 'orphan 书籍正文不得删除');
      assert.equal(plan.dataVersion, 'dv-test-1');
    } finally { dom.window.close(); }
  });

  test('校验通过的下载会替换正文并最后写元数据', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b2']);
      mem.set('zl_meta:b2', { bookId: 'b2', sha256: 'old-hash', size: 1 });
      mem.set('zl_book:b2', { id: 'b2', title: '旧正文' });

      const plan = await win.checkForUpdates({ auto: false });
      const result = await win.applyDataUpdate(plan, { concurrency: 1 });

      assert.equal(result.success, 1);
      assert.equal(result.failed, 0);
      const stored = mem.get('zl_book:b2');
      assert.equal(stored.title, '书二');
      const meta = mem.get('zl_meta:b2');
      assert.equal(meta.sha256, sha(fixtures.raw.b2));
      assert.equal(meta.size, fixtures.raw.b2.length);
    } finally { dom.window.close(); }
  });

  test('下载内容与 shard 哈希不符时，保留旧正文和旧元数据', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b2']);
      const oldMeta = { bookId: 'b2', sha256: 'old-hash', size: 1 };
      mem.set('zl_meta:b2', oldMeta);
      mem.set('zl_book:b2', { id: 'b2', title: '旧正文' });

      const plan = await win.checkForUpdates({ auto: false });
      fixtures.files['s1/b2.json'] = jsonBuf({ id: 'b2', title: '脏数据', chapters: [] });
      const result = await win.applyDataUpdate(plan, { concurrency: 1 });

      assert.equal(result.success, 0);
      assert.equal(result.failed, 1);
      assert.match(result.errors[0].error, /SHA-256|大小校验/);
      assert.equal(mem.get('zl_book:b2').title, '旧正文');
      assert.deepEqual(mem.get('zl_meta:b2'), oldMeta);
    } finally { dom.window.close(); }
  });

  test('manifest 哈希不匹配时拒绝更新且不覆盖本地索引', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b2']);
      mem.set('zl_index', { version: 1, books: [{ id: 'old' }] });
      fixtures.manifestBytes = Buffer.from(fixtures.manifestBytes.toString('utf8').replace('dv-test-1', 'tampered'));
      // release still references the original manifest hash
      await assert.rejects(() => win.checkForUpdates({ auto: false }), /SHA-256|大小校验|release|manifest/);
      assert.deepEqual(mem.get('zl_index'), { version: 1, books: [{ id: 'old' }] });
    } finally { dom.window.close(); }
  });

  test('检查更新只记录校验版本，不提前写 PWA 的已应用版本标记', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b2']);
      mem.set('zl_meta:b2', { bookId: 'b2', sha256: 'old-hash', size: 1 });
      win.localStorage.setItem('bk_data_version', 'applied-old');

      const plan = await win.checkForUpdates({ auto: false });

      assert.equal(plan.needUpdate, true);
      assert.equal(win.localStorage.getItem('bk_data_version'), 'applied-old',
        '下载尚未执行，PWA 的已应用版本标记不得变化');
    } finally { dom.window.close(); }
  });

  test('取消更新会等待在途任务退出，不把已取消批次当成成功或失败', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b1', 'b2']);
      mem.set('zl_meta:b1', { bookId: 'b1', sha256: 'old-1', size: 1 });
      mem.set('zl_meta:b2', { bookId: 'b2', sha256: 'old-2', size: 1 });
      mem.set('zl_book:b1', { id: 'b1', title: '旧正文1' });
      mem.set('zl_book:b2', { id: 'b2', title: '旧正文2' });

      const plan = await win.checkForUpdates({ auto: false });
      const originalFetch = win.fetch;
      const pending = [];
      win.fetch = function (url) {
        const path = String(url).split('?')[0];
        if (/\/s1\/b[12]\.json$/.test(path)) {
          return new Promise((resolve) => pending.push(() => resolve(originalFetch(url))));
        }
        return originalFetch(url);
      };

      const applying = win.applyDataUpdate(plan, { concurrency: 2 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(pending.length > 0, '应有两个在途下载');
      win.cancelDataUpdate();
      pending.forEach((release) => release());

      const result = await applying;
      assert.equal(result.cancelled, true);
      assert.equal(result.failed, 0, '取消不是下载失败');
      assert.equal(result.success, 0, '取消时不应提交已校验正文');
      assert.equal(mem.get('zl_book:b1').title, '旧正文1');
      assert.equal(mem.get('zl_book:b2').title, '旧正文2');

      // 旧任务必须已经释放更新锁，新任务才能正常执行。
      win.fetch = originalFetch;
      const rerun = await win.applyDataUpdate(plan, { concurrency: 1 });
      assert.equal(rerun.success, 2);
      assert.equal(rerun.cancelled, false);
      assert.equal(mem.get('zl_book:b1').title, '书一');
      assert.equal(mem.get('zl_book:b2').title, '书二');
    } finally { dom.window.close(); }
  });

  test('缺 metadata 的旧缓存标为 legacy，自动检查不重下，手动确认后才校验更新', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b1']);
      mem.set('zl_book:b1', { id: 'b1', title: '旧正文' });

      const plan = await win.checkForUpdates({ auto: false });
      assert.equal(plan.toDownload.length, 0, '旧缓存不能进入自动下载计划');
      assert.deepEqual(Array.from(plan.legacy, (x) => x.bookId), ['b1']);
      assert.equal(plan.upToDate, 0);

      const automatic = await win.applyDataUpdate(plan, {});
      assert.equal(automatic.success, 0);
      assert.equal(mem.get('zl_book:b1').title, '旧正文', '自动检查不得静默重下旧书');
      assert.equal(mem.get('zl_meta:b1'), undefined);

      const manual = await win.DataManager.checkIndexUpdate({ includeLegacy: true });
      assert.equal(manual.updated, true);
      assert.equal(manual.updatedBooks, 1);
      assert.equal(mem.get('zl_book:b1').title, '书一', '用户确认后应校验并更新旧缓存');
      assert.equal(mem.get('zl_meta:b1').sha256, sha(fixtures.raw.b1));
    } finally { dom.window.close(); }
  });

  test('ZIP 通道缺分片校验表时拒绝，不下载也不写入未校验内容', async () => {
    const fixtures = buildFixtures({ noShards: true });
    const { win, mem, dom } = createEnv(fixtures);
    try {
      win.JSZip = function () {};
      let zipRequested = false;
      const originalFetch = win.fetch;
      win.fetch = function (url) {
        if (/\.zip(\?|$)/.test(String(url))) zipRequested = true;
        return originalFetch(url);
      };
      mem.set('zl_downloaded_ids', ['b1']);
      mem.set('zl_book:b1', { id: 'b1', title: '旧正文' });

      await assert.rejects(
        () => win.DataManager._packDl.downloadPack('s1', {}),
        /分片校验表|PACK_SHARD/
      );
      assert.equal(zipRequested, false, '缺校验表时不应浪费流量下载 ZIP');
      assert.equal(mem.get('zl_book:b1').title, '旧正文');
    } finally { dom.window.close(); }
  });

  test('更新完成事件通过 _toast 提示用户', () => {
    const fixtures = buildFixtures();
    const { win, dom } = createEnv(fixtures);
    try {
      let message = '';
      win._toast = (m) => { message = m; };
      win.document.dispatchEvent(new win.CustomEvent('zl:data-updated', {
        detail: { success: 2, failed: 0, cancelled: false },
      }));
      assert.match(message, /资源已更新（2 本）/);
    } finally { dom.window.close(); }
  });

  test('并发检查共用同一在途 Promise，不重复写索引/生成计划', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b2']);
      mem.set('zl_meta:b2', { bookId: 'b2', sha256: 'old-hash', size: 1 });

      const first = win.checkForUpdates({ auto: false });
      const second = win.checkForUpdates({ auto: false });
      assert.strictEqual(first, second, '在途检查必须复用同一个 Promise');
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.dataVersion, b.dataVersion);
      assert.deepEqual(
        Array.from(a.toDownload, (x) => x.bookId),
        Array.from(b.toDownload, (x) => x.bookId)
      );
    } finally { dom.window.close(); }
  });

  test('并发 apply 排队执行且已更新的书不重复下载', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      mem.set('zl_downloaded_ids', ['b2']);
      mem.set('zl_meta:b2', { bookId: 'b2', sha256: 'old-hash', size: 1 });
      mem.set('zl_book:b2', { id: 'b2', title: '旧正文' });
      const plan = await win.checkForUpdates({ auto: false });

      let downloads = 0;
      const originalFetch = win.fetch;
      win.fetch = function (url) {
        if (String(url).split('?')[0].endsWith('/s1/b2.json')) {
          downloads++;
          return new Promise((resolve) => {
            setTimeout(() => resolve(originalFetch(url)), 10);
          });
        }
        return originalFetch(url);
      };

      const first = win.applyDataUpdate(plan, { concurrency: 1 });
      const second = win.applyDataUpdate(plan, { concurrency: 1 });
      const [r1, r2] = await Promise.all([first, second]);
      assert.equal(downloads, 1, '同一本书不能因并发 apply 重复下载');
      assert.equal(r1.success, 1);
      assert.equal(r1.failed, 0);
      assert.equal(r2.failed, 0);
      assert.equal(mem.get('zl_book:b2').title, '书二');
    } finally { dom.window.close(); }
  });
});

describe('单本初始下载的完整性约束', () => {
  test('旧站点完全没有 release.json 时仍可下载（兼容降级）', async () => {
    const fixtures = buildFixtures({ releaseStatus: 404 });
    const { win, mem, dom } = createEnv(fixtures);
    try {
      await win.DataManager.downloadBook('b1', 's1');
      assert.equal(mem.get('zl_book:b1').title, '书一');
      assert.ok(Array.from(mem.get('zl_downloaded_ids')).includes('b1'));
    } finally { dom.window.close(); }
  });

  test('release 存在但分片缺失时拒绝单本下载，不写入未校验正文', async () => {
    const fixtures = buildFixtures({ noShards: true });
    const { win, mem, dom } = createEnv(fixtures);
    try {
      await assert.rejects(
        () => win.DataManager.downloadBook('b1', 's1'),
        /未找到系列分片/
      );
      assert.equal(mem.has('zl_book:b1'), false);
      assert.equal(mem.has('zl_meta:b1'), false);
      assert.equal(mem.has('zl_downloaded_ids'), false);
    } finally { dom.window.close(); }
  });

  test('分片校验表不含目标书时拒绝下载，不能静默跳过校验', async () => {
    const fixtures = buildFixtures({ omitShardBook: 'b1' });
    const { win, mem, dom } = createEnv(fixtures);
    try {
      await assert.rejects(
        () => win.DataManager.downloadBook('b1', 's1'),
        /缺少分片校验项/
      );
      assert.equal(mem.has('zl_book:b1'), false);
    } finally { dom.window.close(); }
  });

  test('release.json 网络错误不会被误判为旧站点', async () => {
    const fixtures = buildFixtures({ releaseStatus: 'network' });
    const { win, mem, dom } = createEnv(fixtures);
    try {
      await assert.rejects(
        () => win.DataManager.downloadBook('b1', 's1'),
        /network down/
      );
      assert.equal(mem.has('zl_book:b1'), false);
      assert.equal(mem.has('zl_downloaded_ids'), false);
    } finally { dom.window.close(); }
  });

  test('正文下载失败时不请求分片校验表，不留下未处理的 shard rejection', async () => {
    const fixtures = buildFixtures();
    const { win, mem, dom } = createEnv(fixtures);
    try {
      let shardRequests = 0;
      const originalFetch = win.fetch;
      win.fetch = function (url) {
        const path = String(url).split('?')[0];
        if (path === 's1/b1.json' || path.endsWith('/s1/b1.json')) {
          return Promise.reject(new TypeError('content down'));
        }
        if (path.endsWith('manifests/s1.json')) shardRequests++;
        return originalFetch(url);
      };
      await assert.rejects(
        () => win.DataManager.downloadBook('b1', 's1'),
        /content down/
      );
      assert.equal(shardRequests, 0);
      assert.equal(mem.has('zl_book:b1'), false);
    } finally { dom.window.close(); }
  });
});

describe('自动检查节流', () => {
  test('检查失败不记录 lastAutoCheck，恢复后下一次自动检查可立即重试', async () => {
    const fixtures = buildFixtures({ releaseStatus: 404 });
    const { win, mem, dom } = createEnv(fixtures);
    try {
      win.BK = { shouldAllowNetworkRequest: () => true };

      await assert.rejects(
        () => win.autoCheckDataUpdates({ throttle: true, autoApply: false }),
        /release|HTTP|未找到/
      );
      const failedState = mem.get('zl_update_state') || {};
      assert.equal(failedState.lastAutoCheck, undefined,
        '网络失败不应让自动检查被锁 6 小时');

      fixtures.releaseStatus = undefined;
      const plan = await win.autoCheckDataUpdates({ throttle: true, autoApply: false });
      assert.equal(plan.skipped, undefined);
      assert.ok(mem.get('zl_update_state').lastAutoCheck > 0);
    } finally { dom.window.close(); }
  });
});
