'use strict';

const test = require('node:test');
const assert = require('node:assert');

const MODULE_PATH = require.resolve('../src/static/js/shared/hot-update.js');

function loadModule(cfg, storage) {
  delete require.cache[MODULE_PATH];
  global.__CX_HOT__ = Object.assign({
    app: 'sg',
    version: '0.6.7',
    baseLine: '0.6',
    platform: 'web',
    autoCheckDefault: true
  }, cfg || {});
  global.localStorage = storage || {
    _data: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this._data, k) ? this._data[k] : null; },
    setItem(k, v) { this._data[k] = String(v); },
    removeItem(k) { delete this._data[k]; }
  };
  require(MODULE_PATH);
  return global.CXHotUpdate;
}

function sha256Hex(bytes) {
  const hot = loadModule();
  return hot._internal.sha256Pure(bytes);
}

test('版本比较与格式校验', () => {
  const hot = loadModule();
  const I = hot._internal;
  assert.deepStrictEqual(I.parseSemver('0.6.7'), { major: 0, minor: 6, patch: 7 });
  assert.deepStrictEqual(I.parseSemver('v1.2'), { major: 1, minor: 2, patch: 0 });
  assert.strictEqual(I.parseSemver('abc'), null);
  assert.ok(I.compareSemver('0.6.7', '0.6.8') < 0);
  assert.ok(I.compareSemver('0.7.0', '0.6.9') > 0);
  assert.strictEqual(I.compareSemver('0.6.7', '0.6.7'), 0);
  assert.strictEqual(I.baseLineOf('0.6.7'), '0.6');
  assert.strictEqual(I.formatBytes(512), '512 B');
  assert.strictEqual(I.formatBytes(1536), '1.5 KB');
  assert.ok(I.isSafeRelPath('js/app.js'));
  assert.strictEqual(I.isSafeRelPath('../secret'), false);
  assert.strictEqual(I.isSafeRelPath('/abs'), false);
  assert.strictEqual(I.isSafeRelPath('a\\b'), false);
});

test('classifyVersion：PWA 全部热更，原生按安装包基线判定', () => {
  const hot = loadModule({ platform: 'web' });
  const I = hot._internal;
  assert.strictEqual(I.classifyVersion('0.6.8', { activeVersion: '0.6.7', baseLine: '0.6' }), 'hot');
  assert.strictEqual(I.classifyVersion('0.6.7', { activeVersion: '0.6.7', baseLine: '0.6' }), 'none');
  assert.strictEqual(I.classifyVersion('1.0.0', { activeVersion: '0.6.7', baseLine: '0.6' }), 'hot');
  const relMin = { baseLine: '0.7', minBase: '0.7' };
  assert.strictEqual(I.classifyVersion('0.7.0', { activeVersion: '0.6.7', baseLine: '0.6' }, relMin), 'base');
  assert.strictEqual(I.classifyVersion('0.6.9', { activeVersion: '0.6.7', baseLine: '0.6' }, { baseLine: '0.6', minBase: '0.6' }), 'hot');

  global.__CX_HOT__.platform = 'android';
  assert.strictEqual(I.classifyVersion('0.7.0', { activeVersion: '0.6.7', baseLine: '0.6' }), 'base');
  assert.strictEqual(I.classifyVersion('0.6.8', { activeVersion: '0.6.7', baseLine: '0.6' }), 'hot');
  assert.strictEqual(I.classifyVersion('0.6.7', { activeVersion: '0.6.7', baseLine: '0.6' }), 'none');
  assert.strictEqual(I.classifyVersion('0.6.6', { activeVersion: '0.6.7', baseLine: '0.6' }), 'none');
  assert.strictEqual(I.classifyVersion('0.5.9', { activeVersion: '0.6.7', baseLine: '0.6' }), 'none');
  assert.strictEqual(I.classifyVersion('0.6.8', { activeVersion: '0.6.7', baseLine: '0.6' }, relMin), 'base');
});

test('SHA-256 纯 JS 实现与标准向量一致', () => {
  const hot = loadModule();
  const I = hot._internal;
  assert.strictEqual(I.sha256Pure(I.utf8Bytes('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.strictEqual(I.sha256Pure(I.utf8Bytes('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  const long = 'a'.repeat(1000);
  assert.strictEqual(I.sha256Pure(I.utf8Bytes(long)), '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
});

test('bytesToBase64 编码正确', () => {
  const hot = loadModule();
  const I = hot._internal;
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255, 65]);
  assert.strictEqual(I.bytesToBase64(bytes), 'AAEC/f7/QQ==');
});

function sha(s) {
  return sha256Hex(new Uint8Array(Buffer.from(s, 'utf8')));
}

test('validateRelease / validateManifest 校验', () => {
  const hot = loadModule();
  const I = hot._internal;
  const release = {
    schema: 1,
    app: 'sg',
    version: '0.6.8',
    baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha('{"a":1}'), size: 7 }
  };
  assert.strictEqual(I.validateRelease(release, 'sg'), release);
  assert.throws(() => I.validateRelease(Object.assign({}, release, { schema: 2 })), /schema/);
  assert.throws(() => I.validateRelease(Object.assign({}, release, { app: 'bible' }), 'sg'), /app/);
  assert.throws(() => I.validateRelease(Object.assign({}, release, { version: 'x' })), /version/);

  const manifest = {
    schema: 1,
    app: 'sg',
    version: '0.6.8',
    files: [
      { path: 'index.html', sha256: sha('index'), size: 5 },
      { path: 'js/app.js', sha256: sha('app'), size: 3 }
    ]
  };
  const normalized = I.validateManifest(manifest, '0.6.8', 'sg');
  assert.strictEqual(normalized.files.length, 2);
  assert.strictEqual(normalized.totalSize, 8);
  assert.throws(() => I.validateManifest({
    schema: 1, app: 'sg', version: '0.6.8',
    files: [{ path: 'js/app.js', sha256: sha('app'), size: 3 }]
  }), /index\.html/);
  assert.throws(() => I.validateManifest({
    schema: 1, app: 'sg', version: '0.6.8',
    files: [
      { path: 'index.html', sha256: sha('index'), size: 5 },
      { path: '../evil', sha256: sha('x'), size: 1 }
    ]
  }), /路径无效/);
  assert.throws(() => I.validateManifest({
    schema: 1, app: 'sg', version: '0.6.8',
    files: [
      { path: 'index.html', sha256: sha('index'), size: 5 },
      { path: 'index.html', sha256: sha('index2'), size: 6 }
    ]
  }), /重复/);
  assert.throws(() => I.validateManifest(manifest, '0.6.9', 'sg'), /version/);
});

test('computeDiff 只下载变化文件', () => {
  const hot = loadModule();
  const I = hot._internal;
  const local = {
    version: '0.6.7',
    files: [
      { path: 'index.html', sha256: sha('index1'), size: 6 },
      { path: 'js/app.js', sha256: sha('app1'), size: 4 }
    ]
  };
  const remote = {
    version: '0.6.8',
    files: [
      { path: 'index.html', sha256: sha('index1'), size: 6 },
      { path: 'js/app.js', sha256: sha('app2'), size: 4 },
      { path: 'js/new.js', sha256: sha('new1'), size: 4 }
    ]
  };
  const diff = I.computeDiff(local, remote, '0.6.7');
  assert.strictEqual(diff.reused.length, 1);
  assert.strictEqual(diff.reused[0].path, 'index.html');
  assert.deepStrictEqual(diff.changed.map((f) => f.path), ['js/app.js', 'js/new.js']);
  assert.strictEqual(diff.totalBytes, 8);

  const full = I.computeDiff(null, remote, '0.6.7');
  assert.strictEqual(full.changed.length, 3);
  const wrongVersion = I.computeDiff(local, remote, '0.6.8');
  assert.strictEqual(wrongVersion.changed.length, 3);
});

test('自动检查设置：新键优先，旧键只读迁移', () => {
  let storage = loadModule({ app: 'sg', autoCheckDefault: true })._internal;
  storage._storage = global.localStorage;
  assert.strictEqual(storage.getAutoCheckSetting(), true);
  global.localStorage.setItem('cx_auto_check_update', '0');
  assert.strictEqual(storage.getAutoCheckSetting(), false);
  global.localStorage.setItem('hot_auto_check_update', '1');
  assert.strictEqual(storage.getAutoCheckSetting(), true);

  storage = loadModule({ app: 'bible', autoCheckDefault: false })._internal;
  assert.strictEqual(storage.getAutoCheckSetting(), false);
  global.localStorage.setItem('cx_auto_check_update', '1');
  assert.strictEqual(storage.getAutoCheckSetting(), true);
  global.localStorage.setItem('hot_auto_check_update', '0');
  assert.strictEqual(storage.getAutoCheckSetting(), false);

  storage = loadModule({ app: 'books', autoCheckDefault: false })._internal;
  assert.strictEqual(storage.getAutoCheckSetting(), false);
  global.localStorage.setItem('bk_auto_check_update', '1');
  assert.strictEqual(storage.getAutoCheckSetting(), true);
});

test('baseUrls 收集：PWA 优先当前 origin，原生读取服务端配置', () => {
  const hot = loadModule({ platform: 'web' });
  global.location = { origin: 'https://example.com' };
  assert.deepStrictEqual(hot._internal.getBaseUrls(), ['https://example.com/']);

  const native = loadModule({ platform: 'android', app: 'sg' });
  global.CX_SERVERS = { appPages: ['https://a.example.com/', 'https://b.example.com'], cloudflare: 'https://c.example.com/' };
  const urls = native._internal.getBaseUrls();
  assert.ok(urls.includes('https://a.example.com/'));
  assert.ok(urls.includes('https://b.example.com/'));
  assert.ok(urls.includes('https://c.example.com/'));
});

test('Web 适配器 meta 读写与版本切换', async () => {
  // 用最小 CacheStorage 模拟
  function makeCache() {
    const map = new Map();
    return {
      async match(req) {
        const res = map.get(typeof req === 'string' ? req : req.url);
        return res ? res.clone() : undefined;
      },
      async put(req, res) { map.set(typeof req === 'string' ? req : req.url, res); },
      async keys() { return Array.from(map.keys()).map((u) => ({ url: u })); },
      _map: map
    };
  }
  const store = new Map();
  global.caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, makeCache());
      return store.get(name);
    },
    async keys() { return Array.from(store.keys()); },
    async delete(name) { return store.delete(name); }
  };
  global.location = { origin: 'https://example.com' };
  const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
  const I = hot._internal;
  const WebResponse = globalThis.Response;
  assert.ok(WebResponse);

  let state = await I.getAdapter().getState();
  assert.strictEqual(state.activeVersion, '0.6.7');

  const manifest = {
    schema: 1, app: 'sg', version: '0.6.8',
    files: [{ path: 'index.html', sha256: sha('<html>new</html>'), size: Buffer.byteLength('<html>new</html>') }]
  };
  await I.getAdapter().beginStage('0.6.8');
  await I.getAdapter().putStageFile('0.6.8', manifest.files[0], I.utf8Bytes('<html>new</html>'), 'text/html');
  await I.getAdapter().commit('0.6.8', manifest);
  let meta = await I.readHotMeta();
  assert.strictEqual(meta.pendingVersion, '0.6.8');
  state = await I.getAdapter().getState();
  assert.strictEqual(state.pendingVersion, '0.6.8');
  assert.strictEqual(state.activeVersion, '0.6.7');

  // 激活新版本（真实流程中会 reload；测试里只检查 meta）
  await I.getAdapter().activate('0.6.8');
  meta = await I.readHotMeta();
  assert.strictEqual(meta.activeVersion, '0.6.8');

  // 模拟下一次启动：页面版本变成 0.6.8
  global.__CX_HOT__.version = '0.6.8';
  const hotNext = loadModule({ platform: 'web', app: 'sg', version: '0.6.8', baseLine: '0.6' });
  state = await hotNext._internal.getAdapter().getState();
  assert.strictEqual(state.activeVersion, '0.6.8');
  const local = await hotNext._internal.getAdapter().readLocalManifest();
  assert.strictEqual(local.version, '0.6.8');
  assert.strictEqual(local.files.length, 1);
});

test('启动清理保留正在暂存的版本缓存', async () => {
  function makeCache() {
    const map = new Map();
    return {
      async match(req) {
        const res = map.get(typeof req === 'string' ? req : req.url);
        return res ? res.clone() : undefined;
      },
      async put(req, res) { map.set(typeof req === 'string' ? req : req.url, res); },
      async keys() { return Array.from(map.keys()).map((u) => ({ url: u })); }
    };
  }
  const store = new Map();
  global.caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, makeCache());
      return store.get(name);
    },
    async keys() { return Array.from(store.keys()); },
    async delete(name) { return store.delete(name); }
  };
  global.location = { origin: 'https://example.com' };
  const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
  const I = hot._internal;
  await I.writeHotMeta({
    app: 'sg',
    baseVersion: '0.6.7',
    baseLine: '0.6',
    activeVersion: '0.6.7',
    previousVersion: '',
    pendingVersion: ''
  });
  await global.caches.open('hot-sg-0.6.7');
  await global.caches.open('hot-sg-0.6.6');
  await global.caches.open('hot-sg-0.6.5');
  await I.getAdapter().beginStage('0.6.8');
  await global.caches.open('hot-sg-0.6.8');

  await I.getAdapter().cleanup();

  const keys = await global.caches.keys();
  assert.ok(keys.includes('hot-sg-0.6.8'), '正在暂存的版本缓存必须保留');
  assert.ok(keys.includes('hot-sg-0.6.7'));
  assert.ok(!keys.includes('hot-sg-0.6.6'));
  assert.ok(!keys.includes('hot-sg-0.6.5'));
});

test('Web 提交前校验暂存文件，缺失或损坏时拒绝提交', async () => {
  function makeCache() {
    const map = new Map();
    return {
      async match(req) {
        const res = map.get(typeof req === 'string' ? req : req.url);
        return res ? res.clone() : undefined;
      },
      async put(req, res) { map.set(typeof req === 'string' ? req : req.url, res); },
      async keys() { return Array.from(map.keys()).map((u) => ({ url: u })); }
    };
  }
  const store = new Map();
  global.caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, makeCache());
      return store.get(name);
    },
    async keys() { return Array.from(store.keys()); },
    async delete(name) { return store.delete(name); }
  };
  global.location = { origin: 'https://example.com' };
  const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
  const I = hot._internal;
  const manifest = {
    schema: 1, app: 'sg', version: '0.6.8',
    files: [{ path: 'index.html', sha256: sha('<html>new</html>'), size: Buffer.byteLength('<html>new</html>') }]
  };
  await I.getAdapter().beginStage('0.6.8');
  await assert.rejects(() => I.getAdapter().commit('0.6.8', manifest), /暂存文件缺失/);

  // 大小相同但内容被篡改：必须校验出哈希不一致
  await I.getAdapter().putStageFile('0.6.8', manifest.files[0], I.utf8Bytes('<html>bad</html>'), 'text/html');
  assert.strictEqual(Buffer.byteLength('<html>bad</html>'), manifest.files[0].size);
  await assert.rejects(() => I.getAdapter().commit('0.6.8', manifest), /暂存文件校验失败/);

  let meta = await I.readHotMeta();
  assert.ok(!meta || meta.pendingVersion !== '0.6.8');

  await I.getAdapter().putStageFile('0.6.8', manifest.files[0], I.utf8Bytes('<html>new</html>'), 'text/html');
  await I.getAdapter().commit('0.6.8', manifest);
  meta = await I.readHotMeta();
  assert.strictEqual(meta.pendingVersion, '0.6.8');
});

test('PWA 启动未加载新版本：先重试一次，再回退到上一版本', async () => {
  const store = new Map();
  function makeCache() {
    const map = new Map();
    return {
      async match(req) {
        const res = map.get(typeof req === 'string' ? req : req.url);
        return res ? res.clone() : undefined;
      },
      async put(req, res) { map.set(typeof req === 'string' ? req : req.url, res); },
      async keys() { return Array.from(map.keys()).map((u) => ({ url: u })); }
    };
  }
  global.caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, makeCache());
      return store.get(name);
    },
    async keys() { return Array.from(store.keys()); },
    async delete(name) { return store.delete(name); }
  };
  global.location = { origin: 'https://example.com', reload() {} };
  const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
  const I = hot._internal;
  await I.writeHotMeta({
    app: 'sg', baseVersion: '0.6.8', baseLine: '0.6',
    activeVersion: '0.6.8', previousVersion: '0.6.7',
    pendingVersion: '', bootPending: true, bootAttempts: 0
  });

  // 第一次加载仍是旧版本脚本（BUILD_VERSION=0.6.7）→ 记录失败并重载
  await I.init();
  await new Promise((r) => setTimeout(r, 100));
  let meta = await I.readHotMeta();
  assert.strictEqual(meta.activeVersion, '0.6.8');
  assert.strictEqual(meta.bootAttempts, 1);
  assert.strictEqual(meta.bootPending, true);

  // 第二次加载仍旧 → 达到上限，回退上一版本
  const hot2 = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
  await hot2._internal.init();
  await new Promise((r) => setTimeout(r, 100));
  meta = await hot2._internal.readHotMeta();
  assert.strictEqual(meta.activeVersion, '0.6.7');
  assert.strictEqual(meta.previousVersion, '');
  assert.strictEqual(meta.bootPending, false);
  assert.strictEqual(meta.bootAttempts, 0);
});

test('弹框优先复用各端 CX.openDialog / BK.openDialog', async () => {
  let opened = null;
  let closed = false;
  let clickHandler = null;
  global.CX = {
    openDialog(o) {
      opened = o;
      return {
        mask: {
          addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
          querySelector() { return null; }
        },
        close() { closed = true; }
      };
    }
  };
  try {
    const hot = loadModule();
    const p = hot._internal.showActionDialog({ title: '发现新版本', desc: '说明', confirmText: '立即更新', cancelText: '稍后' });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(opened && opened.html.includes('cx-dialog'));
    assert.ok(opened.html.includes('cx-dialog-confirm'));
    assert.strictEqual(typeof opened.onClose, 'function');
    clickHandler({ target: { getAttribute(k) { return k === 'data-hot' ? 'confirm' : null; }, parentNode: null } });
    assert.strictEqual(await p, 'confirm');
    assert.strictEqual(closed, true);
  } finally {
    delete global.CX;
  }
});

test('更新内容：版本筛选、排序与非法键过滤', () => {
  const hot = loadModule();
  const I = hot._internal;
  const clog = {
    'v0.6.5': { date: 'd1', new: ['a'], opt: [], fix: [] },
    '0.7.0': { date: 'd2', fix: ['b'] },
    '0.6.9': { date: 'd3' },
    'bad': { date: 'x' },
    '0.7.1': { new: 'single' }
  };
  assert.deepStrictEqual(I.parseChangelog(clog).map((e) => e.version), ['0.7.1', '0.7.0', '0.6.9', '0.6.5']);

  const avail = I.selectChangelogView(clog, { current: '0.6.5', latest: '0.7.1', inline: 'between' });
  assert.deepStrictEqual(avail.inline, ['0.7.1', '0.7.0', '0.6.9']);
  assert.deepStrictEqual(avail.history, ['0.6.5']);

  const latest = I.selectChangelogView(clog, { current: '0.7.1', latest: '0.7.1', inline: 'current' });
  assert.deepStrictEqual(latest.inline, ['0.7.1']);
  assert.deepStrictEqual(latest.history, ['0.7.1', '0.7.0', '0.6.9', '0.6.5']);

  const none = I.selectChangelogView({}, { current: '0.7.0', latest: '0.7.1', inline: 'between' });
  assert.deepStrictEqual(none.inline, []);
  assert.deepStrictEqual(none.history, []);
});

test('更新内容：渲染转义与分组', () => {
  const I = loadModule()._internal;
  const list = I.parseChangelog({
    '0.7.0': { date: '2026-12-25', new: ['<img src=x onerror=1>'], opt: ['o'], fix: ['f'] }
  });
  const html = I.renderChangelogVersions(['0.7.0'], list);
  assert.ok(html.indexOf('&lt;img src=x onerror=1&gt;') >= 0);
  assert.ok(html.indexOf('<img') < 0);
  assert.ok(html.indexOf('新增') >= 0 && html.indexOf('优化') >= 0 && html.indexOf('修复') >= 0);

  const two = I.parseChangelog({ '0.7.0': {}, '0.7.1': {} });
  assert.ok(I.renderChangelogVersions(['0.7.1', '0.7.0'], two).indexOf('本次更新包含以下版本') >= 0);
  assert.ok(I.renderChangelogVersions(['0.7.1', '0.7.0'], two, true).indexOf('本次更新包含以下版本') < 0);
});

test('changelog 拉取：主站失败回退备用站、成功缓存、异常返回 null', async () => {
  const calls = [];
  const optsList = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push(String(url));
    optsList.push(opts || {});
    if (String(url).indexOf('https://a.example/') === 0) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ '0.7.0': { new: ['x'] } }) };
  };
  try {
    const I = loadModule()._internal;
    const data = await I.fetchChangelog('https://a.example/', ['https://b.example/']);
    assert.ok(data && data['0.7.0']);
    assert.strictEqual(calls.length, 2);
    // 必须用 no-cache：SW 放行 no-cache 请求，避免命中 SW 缓存里的旧 changelog
    assert.strictEqual(optsList[0].cache, 'no-cache');
    assert.strictEqual(optsList[1].cache, 'no-cache');

    const cached = await I.fetchChangelog('https://a.example/', ['https://b.example/']);
    assert.ok(cached && cached['0.7.0']);
    assert.strictEqual(calls.length, 2);

    global.fetch = async () => { throw new Error('network down'); };
    assert.strictEqual(await I.fetchChangelog('https://c.example/', []), null);

    global.fetch = async () => ({ ok: true, status: 200, text: async () => 'not-json' });
    assert.strictEqual(await I.fetchChangelog('https://d.example/', []), null);
  } finally {
    global.fetch = origFetch;
  }
});

test('检查更新弹窗：仅传 changelog 时渲染更新内容区块', async () => {
  let opened = null;
  let clickHandler = null;
  let closed = false;
  global.CX = {
    openDialog(o) {
      opened = o;
      return {
        mask: {
          addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
          querySelector() { return null; }
        },
        close() { closed = true; }
      };
    }
  };
  try {
    const hot = loadModule();
    const p = hot._internal.showActionDialog({
      title: '发现新版本 v0.7.1', desc: '说明', confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok',
      changelog: { data: { '0.7.1': { new: ['x'] } }, current: '0.7.0', latest: '0.7.1', inline: 'between' }
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(opened.html.indexOf('data-hot-cl') >= 0);
    assert.ok(opened.html.indexOf('历史版本') >= 0);
    clickHandler({ target: { getAttribute(k) { return k === 'data-hot' ? 'confirm' : null; }, parentNode: null } });
    assert.strictEqual(await p, 'ok');
    assert.strictEqual(closed, true);

    opened = null;
    closed = false;
    const p2 = hot._internal.showActionDialog({
      title: '检查更新', desc: '已是最新', confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(opened.html.indexOf('data-hot-cl') < 0);
    assert.ok(opened.html.indexOf('历史版本') < 0);
    clickHandler({ target: { getAttribute(k) { return k === 'data-hot' ? 'confirm' : null; }, parentNode: null } });
    assert.strictEqual(await p2, 'ok');
  } finally {
    delete global.CX;
  }
});

test('自动检查同步结束后手动检查立即可用且不会卡死（回归）', () => {
  // 用子进程隔离：修复前这里的无限微任务递归会占满主线程并 OOM，只有超时终止子进程才能安全暴露回归
  const { execFileSync } = require('node:child_process');
  const script = [
    "const MODULE_PATH = process.argv[1];",
    "global.__CX_HOT__ = { app: 'sg', version: '0.6.7', baseLine: '0.6', platform: 'web', autoCheckDefault: true, baseUrl: 'https://example.test/' };",
    "const data = { hot_last_check: String(Date.now()) };",
    "global.localStorage = {",
    "  getItem(k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },",
    "  setItem(k, v) { data[k] = String(v); },",
    "  removeItem(k) { delete data[k]; }",
    "};",
    "global.fetch = async () => ({",
    "  ok: true, status: 200,",
    "  text: async () => JSON.stringify({ schema: 1, app: 'sg', version: '0.6.7', baseLine: '0.6',",
    "    manifest: { file: 'hot/manifest.json', sha256: '0'.repeat(64), size: 0 } })",
    "});",
    "require(MODULE_PATH);",
    "(async () => {",
    "  const hot = global.CXHotUpdate;",
    "  // 6 小时内已检查过：自动检查在第一个 await 之前同步返回 throttled",
    "  const auto = await hot.checkForUpdates({ manual: false });",
    "  if (auto.status !== 'throttled') throw new Error('auto: ' + auto.status);",
    "  // 紧接着手动检查：修复前 activeTask 仍指向已结束的 Promise，会无限递归微任务导致主线程卡死",
    "  const statusEl = { textContent: '' };",
    "  const manual = await hot.checkForUpdates({ manual: true, statusEl });",
    "  if (manual.status !== 'up-to-date') throw new Error('manual: ' + manual.status);",
    "  if (statusEl.textContent !== '已是最新版本') throw new Error('statusEl: ' + statusEl.textContent);",
    "  process.stdout.write('OK');",
    "  process.exit(0);",
    "})().catch((e) => { console.error(e); process.exit(1); });"
  ].join('\n');
  const out = execFileSync(process.execPath, ['-e', script, MODULE_PATH], {
    timeout: 8000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  assert.match(out, /OK/);
});

test('启动清理遇到更新任务进行中会延后重试，任务结束后完成清理', async () => {
  function makeCache() {
    const map = new Map();
    return {
      async match(req) {
        const res = map.get(typeof req === 'string' ? req : req.url);
        return res ? res.clone() : undefined;
      },
      async put(req, res) { map.set(typeof req === 'string' ? req : req.url, res); },
      async keys() { return Array.from(map.keys()).map((u) => ({ url: u })); }
    };
  }
  const store = new Map();
  global.caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, makeCache());
      return store.get(name);
    },
    async keys() { return Array.from(store.keys()); },
    async delete(name) { return store.delete(name); }
  };
  let releaseFetch = null;
  const origFetch = global.fetch;
  global.fetch = () => new Promise((resolve) => { releaseFetch = resolve; });
  try {
    const hot = loadModule({
      platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6',
      autoCheckDefault: false, bootSettleMs: 60000,
      cleanupDelayMs: 5, cleanupRetryMs: 5, cleanupMaxRetries: 50, fetchTimeoutMs: 60000
    });
    const I = hot._internal;
    await I.writeHotMeta({
      app: 'sg', baseVersion: '0.6.7', baseLine: '0.6',
      activeVersion: '0.6.7', previousVersion: '', pendingVersion: ''
    });
    await global.caches.open('hot-sg-0.6.7');
    await global.caches.open('hot-sg-0.6.6');

    // 让手动检查停在 fetch 上，模拟启动清理到点时更新任务正进行中
    const statusEl = { textContent: '' };
    const checking = hot.checkForUpdates({ manual: true, statusEl });
    await new Promise((r) => setTimeout(r, 10));

    I.scheduleStartupCleanup();
    await new Promise((r) => setTimeout(r, 30));
    let keys = await global.caches.keys();
    assert.ok(keys.includes('hot-sg-0.6.6'), '更新任务进行中不能清理旧版本缓存');

    releaseFetch({
      ok: true, status: 200,
      text: async () => JSON.stringify({
        schema: 1, app: 'sg', version: '0.6.7', baseLine: '0.6',
        manifest: { file: 'hot/manifest.json', sha256: '0'.repeat(64), size: 0 }
      })
    });
    const result = await checking;
    assert.strictEqual(result.status, 'up-to-date');

    await new Promise((r) => setTimeout(r, 40));
    keys = await global.caches.keys();
    assert.ok(keys.includes('hot-sg-0.6.7'));
    assert.ok(!keys.includes('hot-sg-0.6.6'), '任务结束后应补做延后的启动清理');
  } finally {
    global.fetch = origFetch;
  }
});
