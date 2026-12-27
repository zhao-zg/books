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
  // PWA 永远走热更，不受 minBase/baseLine 影响（否则 0.7.x PWA 会被 0.8.x 发布误判成“需要更新应用”）
  assert.strictEqual(I.classifyVersion('0.7.0', { activeVersion: '0.6.7', baseLine: '0.6' }, relMin), 'hot');
  assert.strictEqual(I.classifyVersion('0.8.1', { activeVersion: '0.7.9', baseLine: '0.7' }, { baseLine: '0.8', minBase: '0.8' }), 'hot');
  assert.strictEqual(I.classifyVersion('0.6.9', { activeVersion: '0.6.7', baseLine: '0.6' }, { baseLine: '0.6', minBase: '0.6' }), 'hot');

  global.__CX_HOT__.platform = 'android';
  assert.strictEqual(I.classifyVersion('0.7.0', { activeVersion: '0.6.7', baseLine: '0.6' }), 'base');
  assert.strictEqual(I.classifyVersion('0.8.1', { activeVersion: '0.7.9', baseLine: '0.7' }, { baseLine: '0.8', minBase: '0.8' }), 'base');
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

test('原生适配器：读取基准包清单并按 fromBase 提交', async () => {
  const baseManifest = {
    schema: 1, app: 'sg', version: '0.7.0',
    files: [{ path: 'index.html', sha256: sha('base'), size: 4 }]
  };
  const calls = [];
  global.Capacitor = {
    Plugins: {
      HotUpdate: {
        getInfo: async () => ({
          baseVersion: '0.7.0', baseLine: '0.7', activeVersion: '0.7.9',
          previousVersion: '', pendingVersion: '', bootPending: false, fromBaseSupported: true
        }),
        readLocalManifest: async (args) => {
          calls.push(['readLocalManifest', args]);
          return { manifest: JSON.stringify(baseManifest) };
        },
        commit: async (args) => { calls.push(['commit', args]); return { pending: true }; }
      }
    }
  };
  try {
    const hot = loadModule({ platform: 'android', app: 'sg', version: '0.7.9', baseLine: '0.7' });
    const I = hot._internal;
    const ap = I.getAdapter();
    const st = await ap.getState();
    assert.strictEqual(st.fromBaseSupported, true);
    assert.strictEqual(st.baseVersion, '0.7.0');

    const m = await ap.readBaseManifest();
    assert.deepStrictEqual(calls[0], ['readLocalManifest', { base: true }]);
    assert.strictEqual(m.version, '0.7.0');

    await ap.commit('0.7.9', baseManifest, { fromBase: true });
    assert.strictEqual(calls[1][0], 'commit');
    assert.strictEqual(calls[1][1].fromBase, true);
    assert.strictEqual(calls[1][1].version, '0.7.9');
  } finally {
    delete global.Capacitor;
  }
});


function installDialogHost(choice) {
  const opens = [];
  global.CX = {
    openDialog(o) {
      const rec = { html: o.html || '', clicked: null, mask: null, closed: false };
      opens.push(rec);
      const listeners = [];
      let pendingAuto = null;
      function fireClick(act) {
        const evt = { target: { getAttribute(k) { return k === 'data-hot' ? act : null; }, parentNode: null } };
        listeners.slice().forEach((fn) => { try { fn(evt); } catch (e) {} });
      }
      function scheduleAuto() {
        if (pendingAuto) return;
        pendingAuto = setTimeout(() => {
          pendingAuto = null;
          if (rec.clicked) return;
          const html = rec.html;
          const hasConfirm = /data-hot="confirm"/.test(html);
          const hasLater = /data-hot="later"/.test(html);
          const hasExtra = /data-hot="extra"/.test(html);
          if (!hasConfirm) return;
          let act = null;
          if (!hasLater) {
            act = 'confirm'; // 仅“知道了”的提示/失败框
          } else if (typeof choice === 'function') {
            act = choice(html, opens.indexOf(rec));
          } else if (choice === 'cancel') {
            act = 'close';
          } else if (choice === 'extra' && hasExtra) {
            act = 'extra';
          } else if (choice === 'later' && hasLater) {
            act = 'later';
          } else if (choice !== 'none') {
            act = 'confirm';
          }
          if (!act) return;
          rec.clicked = act;
          if (act === 'close') { if (typeof o.onClose === 'function') o.onClose(); }
          else fireClick(act);
        }, 0);
      }
      const mask = {
        get innerHTML() { return rec.html; },
        set innerHTML(v) { rec.html = String(v || ''); },
        addEventListener(type, fn) { if (type === 'click') { listeners.push(fn); scheduleAuto(); } },
        removeEventListener(type, fn) { if (type === 'click') { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } },
        querySelector() { return null; },
        get isConnected() { return !rec.closed; }
      };
      rec.mask = mask;
      rec.click = fireClick;
      return {
        mask,
        close() {
          if (rec.closed) return;
          rec.closed = true;
          if (typeof o.onClose === 'function') o.onClose();
        }
      };
    }
  };
  return opens;
}

function makeTestCache() {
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

function installTestCaches(initial) {
  const store = new Map();
  for (const name of initial || []) store.set(name, makeTestCache());
  global.caches = {
    async open(name) { if (!store.has(name)) store.set(name, makeTestCache()); return store.get(name); },
    async keys() { return Array.from(store.keys()); },
    async delete(name) { return store.delete(name); }
  };
  return store;
}

function pwaFixture() {
  const html = '<html>new</html>';
  const manifestText = JSON.stringify({
    schema: 1, app: 'sg', version: '0.6.7',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  });
  const release = {
    schema: 1, app: 'sg', version: '0.6.7', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  return { html, manifestText, release };
}

function installFetchMock(manifestText, html, opts) {
  const fetched = [];
  global.fetch = async (url, o) => {
    const u = String(url);
    fetched.push({ url: u, cache: o && o.cache });
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    if (u.includes('index.html')) {
      if (opts && typeof opts.onFile === 'function') opts.onFile(u);
      if (opts && opts.failFile) return { ok: false, status: 500 };
      const buf = Buffer.from(html, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'text/html' } };
    }
    return { ok: false, status: 404 };
  };
  return fetched;
}

test('重新下载（PWA）：先下到暂存桶校验，再切换并清理；默认只清旧热更桶', async () => {
  const { html, manifestText, release } = pwaFixture();
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.6', 'hot-sg-0.6.7', 'cx-main-0.6.7']);
  const oldRes = new Response('<html>old</html>', { headers: { 'Content-Type': 'text/html' } });
  store.get('hot-sg-0.6.7')._map.set('https://example.com/index.html', oldRes);
  const openedCaches = [];
  const origOpen = global.caches.open;
  global.caches.open = async function (name) { openedCaches.push(name); return origOpen.call(global.caches, name); };
  global.location = { origin: 'https://example.com', reload() {} };
  const opens = installDialogHost('confirm');
  let untouchedWhileDownloading = false;
  const fetched = installFetchMock(manifestText, html, {
    onFile: () => {
      // 下载阶段正式版本桶必须还是旧内容（写入的是暂存桶）
      untouchedWhileDownloading = store.get('hot-sg-0.6.7')._map.get('https://example.com/index.html') === oldRes;
    }
  });
  const origFetch = global.fetch;
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const I = hot._internal;
    const res = await I.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');

    // 先确认后下载：确认框给出预计下载大小与文件数，并提供“彻底重装”选项
    assert.ok(opens.length >= 1 && /预计下载/.test(opens[0].html), '应先弹出预计下载大小确认框');
    assert.ok(opens[0].html.includes('data-hot="extra"'), 'PWA 确认框应提供彻底重装选项');
    assert.ok(opens[0].html.includes('预计下载：16 B（1 个文件）'), '预计下载量/文件数应与清单一致');

    // 下载阶段写的是独立暂存桶：正式桶在下载时仍是旧内容，暂存桶确实被打开/写入
    assert.ok(openedCaches.includes('hot-sg-0.6.7-stage'), '下载阶段应使用独立暂存桶');
    assert.ok(untouchedWhileDownloading, '下载期间正式版本桶不应被改动');

    // 全量重新下载（走网络校验），暂存桶在切换后删除，正式桶重建
    assert.ok(fetched.some((f) => f.url.includes('index.html') && f.cache === 'no-cache'));
    assert.ok(!store.has('hot-sg-0.6.7-stage'), '暂存桶应在切换后删除');
    const finalMap = store.get('hot-sg-0.6.7')._map;
    const newRes = finalMap.get('https://example.com/index.html');
    assert.ok(newRes, '新版本桶应包含重新下载的 index.html');
    assert.strictEqual(await newRes.text(), html);
    assert.ok(finalMap.has('https://example.com/hot/manifest.json'), '清单应写入新版本桶');

    // 默认只清旧热更桶，保留业务/数据缓存
    assert.ok(!store.has('hot-sg-0.6.6'), '旧热更桶应清理');
    assert.ok(store.has('cx-main-0.6.7'), '默认不清理业务/数据缓存');

    const meta = await I.readHotMeta();
    assert.strictEqual(meta.activeVersion, '0.6.7');
    assert.strictEqual(meta.pendingVersion, '');
    assert.strictEqual(meta.bootPending, true);
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('重新下载（PWA）：选“彻底重装”时额外清空全部缓存与旧标记', async () => {
  const { html, manifestText, release } = pwaFixture();
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.6', 'hot-sg-0.6.7', 'cx-main-0.6.7', 'bk-data-0.6.7']);
  global.location = { origin: 'https://example.com', reload() {} };
  installDialogHost('extra');
  installFetchMock(manifestText, html);
  const origFetch = global.fetch;
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    global.localStorage.setItem('bk_pwa_version', '0.6.7');
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');
    assert.ok(!store.has('cx-main-0.6.7'), '彻底重装应清掉业务缓存');
    assert.ok(!store.has('bk-data-0.6.7'), '彻底重装应清掉安装包缓存');
    assert.ok(!store.has('hot-sg-0.6.6'));
    assert.ok(store.has('hot-sg-0.6.7'));
    assert.ok(store.has('hot-meta'));
    assert.strictEqual(global.localStorage.getItem('bk_pwa_version'), null);
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('重新下载（PWA）：下载失败只丢弃暂存桶，当前版本与旧缓存保持不动', async () => {
  const { manifestText, release } = pwaFixture();
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.7', 'hot-sg-0.6.6']);
  const oldHtml = '<html>old</html>';
  store.get('hot-sg-0.6.7')._map.set('https://example.com/index.html', new Response(oldHtml, { headers: { 'Content-Type': 'text/html' } }));
  global.location = { origin: 'https://example.com', reload() {} };
  installDialogHost('confirm');
  installFetchMock(manifestText, '<html>new</html>', { failFile: true });
  const origFetch = global.fetch;
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'error');
    assert.ok(!store.has('hot-sg-0.6.7-stage'), '失败的暂存桶应被丢弃');
    assert.ok(store.has('hot-sg-0.6.7'), '当前版本桶不能被删除');
    assert.strictEqual(await store.get('hot-sg-0.6.7')._map.get('https://example.com/index.html').text(), oldHtml);
    assert.ok(store.has('hot-sg-0.6.6'), '失败时旧热更缓存也不应清理');
    const meta = await hot._internal.readHotMeta();
    assert.ok(!meta || !meta.pendingVersion, '失败不应写入待生效版本');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('重新下载（PWA）：确认框取消则不下载、不动缓存', async () => {
  const { manifestText, release } = pwaFixture();
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.7']);
  global.location = { origin: 'https://example.com', reload() {} };
  installDialogHost('cancel');
  const fetched = installFetchMock(manifestText, '<html>new</html>');
  const origFetch = global.fetch;
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'cancelled');
    assert.ok(!fetched.some((f) => f.url.includes('index.html')), '取消后不应下载文件');
    assert.ok(store.has('hot-sg-0.6.7'));
    assert.ok(!store.has('hot-sg-0.6.7-stage'));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('重新热更（APK）：按基准包清单计算差异，仅下载变化文件并 fromBase 重建', async () => {
  const baseHtml = '<html>base</html>';
  const newHtml = '<html>new</html>';
  const sameJs = 'console.log(1);';
  const baseManifest = {
    schema: 1, app: 'sg', version: '0.7.0',
    files: [
      { path: 'index.html', sha256: sha(baseHtml), size: Buffer.byteLength(baseHtml) },
      { path: 'js/app.js', sha256: sha(sameJs), size: Buffer.byteLength(sameJs) }
    ]
  };
  const manifest = {
    schema: 1, app: 'sg', version: '0.7.9',
    files: [
      { path: 'index.html', sha256: sha(newHtml), size: Buffer.byteLength(newHtml) },
      { path: 'js/app.js', sha256: sha(sameJs), size: Buffer.byteLength(sameJs) }
    ]
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.7.9', baseLine: '0.7',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const calls = { commit: [], activate: [], staged: [], readLocalManifest: [] };
  global.Capacitor = {
    Plugins: {
      HotUpdate: {
        getInfo: async () => ({
          baseVersion: '0.7.0', baseLine: '0.7', activeVersion: '0.7.9',
          previousVersion: '', pendingVersion: '', bootPending: false, fromBaseSupported: true
        }),
        readLocalManifest: async (args) => {
          calls.readLocalManifest.push(args);
          return { manifest: JSON.stringify(args && args.base ? baseManifest : manifest) };
        },
        beginStage: async () => ({ ok: true }),
        writeStageFile: async (args) => { calls.staged.push(args); return { written: 1 }; },
        commit: async (args) => { calls.commit.push(args); return { pending: true }; },
        activate: async (args) => { calls.activate.push(args); return { version: args.version }; },
        markBootOk: async () => ({}),
        rollback: async () => ({}),
        cleanup: async () => ({}),
        discardStage: async () => ({ ok: true })
      }
    }
  };
  const opens = installDialogHost('confirm');
  const fetched = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    fetched.push({ url: u, cache: opts && opts.cache });
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    if (u.includes('index.html')) {
      const buf = Buffer.from(newHtml, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'text/html' } };
    }
    return { ok: false, status: 404 };
  };
  try {
    const hot = loadModule({ platform: 'android', app: 'sg', version: '0.7.9', baseLine: '0.7' });
    const I = hot._internal;
    const res = await I.reapplyUpdate('https://example.com/', release, {
      activeVersion: '0.7.9', baseVersion: '0.7.0', fromBaseSupported: true
    });
    assert.strictEqual(res.status, 'restarting');

    // 先弹大小确认框
    assert.ok(opens.length >= 1 && /预计下载/.test(opens[0].html), '应先弹出预计下载大小确认框');
    assert.ok(opens[0].html.includes('开始重新热更'));
    assert.ok(opens[0].html.includes('预计下载：16 B（1 个文件）'), '预计下载量/文件数应按基准包差异计算');

    // 基准清单通过 base:true 读取；与基准包一致的文件（js/app.js）不下载，只下载变化文件
    assert.deepStrictEqual(calls.readLocalManifest[0], { base: true });
    assert.ok(fetched.some((f) => f.url.includes('/index.html?v=')), '变化文件应下载');
    assert.ok(!fetched.some((f) => f.url.includes('js/app.js')), '与基准包一致的文件不应下载');
    assert.strictEqual(calls.staged.length, 1);
    assert.strictEqual(calls.staged[0].path, 'index.html');
    assert.strictEqual(Buffer.from(calls.staged[0].data, 'base64').toString('utf8'), newHtml);

    // 提交时通知插件从基准包重建（允许同版本重建）
    assert.strictEqual(calls.commit.length, 1);
    assert.strictEqual(calls.commit[0].fromBase, true);
    assert.strictEqual(calls.commit[0].version, '0.7.9');
    assert.strictEqual(calls.activate.length, 1);
    assert.strictEqual(calls.activate[0].version, '0.7.9');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('重新热更（APK）：确认框取消则不下载不重建', async () => {
  const manifest = {
    schema: 1, app: 'sg', version: '0.7.9',
    files: [{ path: 'index.html', sha256: sha('<html>new</html>'), size: 14 }]
  };
  const manifestText = JSON.stringify(manifest);
  const baseManifest = {
    schema: 1, app: 'sg', version: '0.7.0',
    files: [{ path: 'index.html', sha256: sha('<html>base</html>'), size: 15 }]
  };
  const release = {
    schema: 1, app: 'sg', version: '0.7.9', baseLine: '0.7',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const calls = [];
  global.Capacitor = {
    Plugins: {
      HotUpdate: {
        getInfo: async () => ({ baseVersion: '0.7.0', baseLine: '0.7', activeVersion: '0.7.9', fromBaseSupported: true }),
        readLocalManifest: async (args) => ({ manifest: JSON.stringify(args && args.base ? baseManifest : manifest) }),
        beginStage: async () => { calls.push('beginStage'); return { ok: true }; },
        writeStageFile: async () => { calls.push('writeStageFile'); return {}; },
        commit: async () => { calls.push('commit'); return {}; },
        activate: async () => { calls.push('activate'); return {}; },
        discardStage: async () => ({})
      }
    }
  };
  installDialogHost('cancel');
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    return { ok: false, status: 404 };
  };
  try {
    const hot = loadModule({ platform: 'android', app: 'sg', version: '0.7.9', baseLine: '0.7' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, {
      activeVersion: '0.7.9', baseVersion: '0.7.0', fromBaseSupported: true
    });
    assert.strictEqual(res.status, 'cancelled');
    assert.deepStrictEqual(calls, [], '取消后不应开始下载/提交/激活');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('弹框第三按钮：extraText 点击返回 extraValue；cancelClickValue 优先于 cancelValue', async () => {
  installDialogHost('extra');
  try {
    const hot = loadModule();
    const res = await hot._internal.showActionDialog({
      title: '重新下载', desc: '说明',
      cancelText: '取消', cancelValue: 'cancel',
      extraText: '彻底重装', extraValue: 'full',
      confirmText: '重新下载', confirmValue: 'normal'
    });
    assert.strictEqual(res, 'full');
  } finally { delete global.CX; }

  installDialogHost('later');
  try {
    const hot = loadModule();
    const res = await hot._internal.showActionDialog({
      title: '检查更新', desc: '已是最新版本',
      cancelText: '重新下载', cancelClickValue: 'reapply', cancelValue: 'ok',
      confirmText: '知道了', confirmValue: 'ok'
    });
    assert.strictEqual(res, 'reapply');
  } finally { delete global.CX; }
});

test('手动检查已是最新（PWA）：点“重新下载”走确认并完成重新下载（回归）', async () => {
  const { html, manifestText, release } = pwaFixture();
  const releaseText = JSON.stringify(release);
  const fetched = [];
  const origFetch = global.fetch;
  global.fetch = async (url, o) => {
    const u = String(url);
    fetched.push({ url: u, cache: o && o.cache });
    if (u.includes('hot/release.json')) return { ok: true, status: 200, text: async () => releaseText };
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    if (u.includes('index.html')) {
      const buf = Buffer.from(html, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'text/html' } };
    }
    return { ok: false, status: 404 };
  };
  installTestCaches(['hot-meta', 'hot-sg-0.6.7', 'cx-main-0.6.7']);
  global.location = { origin: 'https://example.com', reload() {} };
  const opens = installDialogHost((h) => {
    if (/data-hot="extra"/.test(h)) return 'confirm';                     // “重新下载”确认框 → 常规重新下载
    if (/data-hot="later"/.test(h) && /重新下载/.test(h)) return 'later'; // “已是最新版本”弹框的次级按钮
    return null;
  });
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    assert.strictEqual(res.status, 'restarting');
    assert.strictEqual(res.reinstall, true);
    assert.ok(opens.some((o) => /已是最新版本/.test(o.html)), '应弹出已是最新版本弹框');
    assert.ok(opens.some((o) => /data-hot="extra"/.test(o.html)), '应弹出重新下载确认框');
    assert.ok(fetched.some((f) => f.url.includes('/index.html?v=')), '应实际重新下载文件');
    const meta = await hot._internal.readHotMeta();
    assert.strictEqual(meta.activeVersion, '0.6.7');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('手动检查已是最新（APK）：旧插件不支持 fromBase 时不显示“重新热更”，新插件才显示', async () => {
  const release = {
    schema: 1, app: 'sg', version: '0.7.9', baseLine: '0.7',
    manifest: { file: 'hot/manifest.json', sha256: sha('{}'), size: 2 }
  };
  const releaseText = JSON.stringify(release);
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('hot/release.json')) return { ok: true, status: 200, text: async () => releaseText };
    return { ok: false, status: 404 };
  };
  async function run(supported) {
    global.Capacitor = {
      Plugins: {
        HotUpdate: {
          getInfo: async () => ({
            baseVersion: '0.7.0', baseLine: '0.7', activeVersion: '0.7.9',
            previousVersion: '', pendingVersion: '', bootPending: false,
            fromBaseSupported: supported
          })
        }
      }
    };
    const opens = installDialogHost('confirm');
    const hot = loadModule({ platform: 'android', app: 'sg', version: '0.7.9', baseLine: '0.7' });
    const res = await hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    return { res, opens };
  }
  try {
    const oldPkg = await run(false);
    assert.strictEqual(oldPkg.res.status, 'up-to-date');
    assert.ok(!oldPkg.opens.some((o) => /重新热更/.test(o.html)), '旧插件不应显示重新热更');
    const newPkg = await run(true);
    assert.strictEqual(newPkg.res.status, 'up-to-date');
    assert.ok(newPkg.opens.some((o) => /重新热更/.test(o.html)), '新插件应显示重新热更');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

let JSDOMCtor = null;
try { JSDOMCtor = require('jsdom').JSDOM; } catch (e) {}

test('重新下载（PWA）：多文件并发下载不超过并发上限，全部写入新桶', async () => {
  const files = [];
  for (let i = 0; i < 5; i++) {
    const path = i === 0 ? 'index.html' : `js/f${i}.js`;
    const body = `<content ${i}>`;
    files.push({ path, body, sha: sha(body) });
  }
  const manifest = {
    schema: 1, app: 'sg', version: '0.6.7',
    files: files.map((f) => ({ path: f.path, sha256: f.sha, size: Buffer.byteLength(f.body) }))
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.6.7', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.7']);
  global.location = { origin: 'https://example.com', reload() {} };
  const opens = installDialogHost('confirm');
  let current = 0;
  let peak = 0;
  let done = 0;
  const hits = {};
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    const rel = files.find((f) => u.includes('/' + f.path + '?'));
    if (rel) {
      current++;
      peak = Math.max(peak, current);
      hits[rel.path] = (hits[rel.path] || 0) + 1;
      await new Promise((r) => setTimeout(r, 5));
      current--;
      done++;
      const buf = Buffer.from(rel.body, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'application/octet-stream' } };
    }
    return { ok: false, status: 404 };
  };
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6', concurrency: 3 });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');
    assert.ok(opens[0].html.includes('预计下载：55 B（5 个文件）'), '多文件预估量应为全部文件总大小');
    assert.strictEqual(done, files.length);
    assert.ok(peak <= 3, `并发不能超过配置上限 3，实际 ${peak}`);
    assert.strictEqual(peak, 3, '应按 3 路并发下载');
    for (const f of files) assert.strictEqual(hits[f.path], 1, `文件应只下载一次: ${f.path}`);
    const finalMap = store.get('hot-sg-0.6.7')._map;
    for (const f of files) assert.ok(finalMap.has('https://example.com/' + f.path), `新桶应包含 ${f.path}`);
    assert.ok(finalMap.has('https://example.com/hot/manifest.json'));
    assert.ok(!store.has('hot-sg-0.6.7-stage'));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('重新下载（PWA）：切换正式桶写入失败时，丢弃后重试一轮并成功', async () => {
  const { html, manifestText, release } = pwaFixture();
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.7']);
  const oldRes = new Response('<html>old</html>', { headers: { 'Content-Type': 'text/html' } });
  store.get('hot-sg-0.6.7')._map.set('https://example.com/index.html', oldRes);
  global.location = { origin: 'https://example.com', reload() {} };
  installDialogHost('confirm');
  const fetched = installFetchMock(manifestText, html);
  let failPutOnce = true;
  const origOpen = global.caches.open;
  global.caches.open = async function (name) {
    const c = await origOpen.call(global.caches, name);
    if (name === 'hot-sg-0.6.7' && !c.__failWrapped) {
      const origPut = c.put.bind(c);
      c.put = async function (req, res) {
        const key = typeof req === 'string' ? req : req.url;
        if (failPutOnce && key.includes('index.html')) {
          failPutOnce = false;
          throw new Error('模拟写入正式桶失败');
        }
        return origPut(req, res);
      };
      c.__failWrapped = true;
    }
    return c;
  };
  const origFetch = global.fetch;
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');
    // 第一轮切换失败 → 丢弃暂存桶 → 第二轮重新下载全部文件并重新提交成功
    assert.strictEqual(fetched.filter((f) => f.url.includes('index.html')).length, 2, '切换失败后应重新下载并重试一次');
    const finalMap = store.get('hot-sg-0.6.7')._map;
    const finalRes = finalMap.get('https://example.com/index.html');
    assert.ok(finalRes, '重试后正式桶应包含新文件');
    assert.strictEqual(await finalRes.text(), html);
    assert.ok(finalMap.has('https://example.com/hot/manifest.json'));
    assert.ok(!store.has('hot-sg-0.6.7-stage'));
    const meta = await hot._internal.readHotMeta();
    assert.strictEqual(meta.activeVersion, '0.6.7');
    assert.strictEqual(meta.pendingVersion, '');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('弹框 DOM 交互（jsdom）：三按钮点击解析、遮罩关闭与进度条取消', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
  const prevDoc = global.document;
  global.document = dom.window.document;
  try {
    const hot = loadModule({ autoInit: false });
    const I = hot._internal;

    // 1) 三按钮弹框：真实 DOM 点击“彻底重装”
    const p = I.showActionDialog({
      title: '重新下载', desc: '说明',
      cancelText: '取消', cancelValue: 'cancel',
      extraText: '彻底重装', extraValue: 'full',
      confirmText: '重新下载', confirmValue: 'normal'
    });
    await new Promise((r) => setTimeout(r, 0));
    const mask = dom.window.document.querySelector('.hot-mask');
    assert.ok(mask, '应渲染弹框遮罩');
    const btns = Array.from(mask.querySelectorAll('button[data-hot]'));
    assert.deepStrictEqual(btns.map((b) => b.getAttribute('data-hot')), ['close', 'later', 'extra', 'confirm']);
    assert.ok(mask.textContent.includes('彻底重装'));
    mask.querySelector('button[data-hot="extra"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(await p, 'full');
    assert.strictEqual(dom.window.document.querySelector('.hot-mask'), null, '选择后弹框应移除');

    // 2) 进度浮层：更新文案/宽度，点取消触发回调，关闭后移除
    const progress = I.showProgressOverlay('正在重新下载 v0.6.7', '准备下载…');
    progress.update('正在下载 1/2', 50);
    const pmask = dom.window.document.querySelector('.hot-mask');
    assert.ok(pmask && pmask.textContent.includes('正在下载 1/2 · 50%'));
    assert.strictEqual(pmask.querySelector('#hotProgressBar').style.width, '50%');
    let cancelled = false;
    progress.onCancel(() => { cancelled = true; });
    pmask.querySelector('button[data-hot="cancel"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(cancelled, true);
    progress.close();
    assert.strictEqual(dom.window.document.querySelector('.hot-mask'), null);

    // 3) 点遮罩空白处关闭按钮弹框 → 解析为 cancelValue
    const p2 = I.showActionDialog({ title: 't', desc: 'd', cancelText: '取消', cancelValue: 'cancel', confirmText: '知道了', confirmValue: 'ok' });
    await new Promise((r) => setTimeout(r, 0));
    const mask2 = dom.window.document.querySelector('.hot-mask');
    mask2.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(await p2, 'cancel');
  } finally {
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    try { dom.window.close(); } catch (e) {}
  }
});

test('原生插件契约：HotUpdatePlugin 支持 base/fromBase 与原子目录切换', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  function findPlugin(dir) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { const r = findPlugin(p); if (r) return r; }
      else if (ent.name === 'HotUpdatePlugin.java') return p;
    }
    return null;
  }
  const javaRoot = path.resolve(__dirname, '..', 'android', 'app', 'src', 'main', 'java');
  const file = findPlugin(javaRoot);
  assert.ok(file, '应存在 HotUpdatePlugin.java');
  const src = fs.readFileSync(file, 'utf8');

  // JS ↔ 原生协议：能力位、基准清单读取、fromBase 重建（允许同版本重建）
  assert.match(src, /ret\.put\("fromBaseSupported", true\)/);
  assert.match(src, /boolean base = call\.getBoolean\("base", false\)/);
  assert.match(src, /if \(!base && !st\.activeVersion\.isEmpty\(\)\)/);
  assert.match(src, /boolean fromBase = call\.getBoolean\("fromBase", false\)/);
  assert.match(src, /if \(!fromBase && version\.equals\(st\.activeVersion\)\)/);
  assert.match(src, /File oldDir = \(fromBase \|\| st\.activeVersion\.isEmpty\(\)\) \? null : versionDir/);

  // 原子切换顺序：旧目录 rename 到 .trash- → 新目录 rename 为正式目录 → 再删除 trash
  const iTrash = src.indexOf('finalDir.renameTo(trash)');
  const iSwap = src.indexOf('temp.renameTo(finalDir)', iTrash);
  const iDeleteTrash = src.indexOf('deleteDir(trash)', iSwap);
  assert.ok(iTrash > 0, '旧目录应先 rename 到 .trash-');
  assert.ok(iSwap > iTrash, '新目录 rename 应在旧目录移走之后');
  assert.ok(iDeleteTrash > iSwap, 'trash 应在切换为正式目录之后再删除');
  assert.ok(!/File finalDir = versionDir\(ctx, version\);\s*\n\s*deleteDir\(finalDir\);/.test(src), '不应先递归删除正式目录');
  // cleanup 兜底清理 .trash- 残留
  assert.match(src, /name\.startsWith\("\.trash-"\)/);
});

test('手动检查（PWA）：发布带 minBase 的新基线版本时仍走热更弹框，不会误入“需要更新应用”（回归）', async () => {
  const html = '<html>new</html>';
  const manifest = {
    schema: 1, app: 'sg', version: '0.8.1',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.8.1', baseLine: '0.8', minBase: '0.8',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const releaseText = JSON.stringify(release);
  const fetched = [];
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes('hot/release.json')) return { ok: true, status: 200, text: async () => releaseText };
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    return { ok: false, status: 404 };
  };
  global.location = { origin: 'https://example.com', reload() {} };
  const opens = installDialogHost((h) => {
    // 在“发现新版本”弹框上点“稍后”，避免真的下载
    if (/发现新版本/.test(h) && /data-hot="later"/.test(h)) return 'later';
    return null;
  });
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.7.9', baseLine: '0.7' });
    const res = await hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    assert.strictEqual(res.status, 'available');
    assert.strictEqual(res.dismissed, true);
    const hotDialog = opens.find((o) => /发现新版本 v0\.8\.1/.test(o.html));
    assert.ok(hotDialog, '应展示热更弹框（发现新版本 v0.8.1）');
    assert.ok(/预计下载/.test(hotDialog.html));
    assert.ok(!opens.some((o) => /需要更新应用/.test(o.html)), 'PWA 不应出现“需要更新应用”包更弹框');
    assert.ok(fetched.some((u) => u.includes('hot/manifest.json')), '热更流程应拉取清单计算差异');
    assert.ok(!fetched.some((u) => u.includes('version.json')), '不应走旧版 PWA 全量缓存流程');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('检查更新结果复用“检查中”弹框：同一宿主弹框原地更新，不关闭重开', async () => {
  const html = '<html>new</html>';
  const manifest = {
    schema: 1, app: 'sg', version: '0.6.8',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.6.8', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const releaseText = JSON.stringify(release);
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/release.json')) return { ok: true, status: 200, text: async () => releaseText };
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    return { ok: false, status: 404 };
  };
  global.location = { origin: 'https://example.com', reload() {} };
  const opens = installDialogHost((h) => (/发现新版本/.test(h) && /data-hot="later"/.test(h)) ? 'later' : null);
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    assert.strictEqual(res.status, 'available');
    assert.strictEqual(res.dismissed, true);
    assert.strictEqual(opens.length, 1, '检查中弹框应原地复用，不能新开第二个宿主弹框');
    assert.ok(/发现新版本 v0\.6\.8/.test(opens[0].html), '同一弹框内容应更新为发现新版本');
    assert.ok(/预计下载/.test(opens[0].html));
    assert.strictEqual(opens[0].clicked, 'later');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('弹框复用（DOM）：检查更新原地变为结果弹框，遮罩始终只有一个', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
  const prevDoc = global.document;
  const prevCX = global.CX;
  global.document = dom.window.document;
  delete global.CX;
  const html = '<html>new</html>';
  const manifest = {
    schema: 1, app: 'sg', version: '0.6.8',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.6.8', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const releaseText = JSON.stringify(release);
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/release.json')) return { ok: true, status: 200, text: async () => releaseText };
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    return { ok: false, status: 404 };
  };
  global.location = { origin: 'https://example.com', reload() {} };
  function waitFor(fn, ms) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      (function tick() {
        let v = false;
        try { v = !!fn(); } catch (e) {}
        if (v) return resolve();
        if (Date.now() - t0 > ms) return reject(new Error('waitFor timeout'));
        setTimeout(tick, 10);
      })();
    });
  }
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6', autoInit: false });
    const p = hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    await waitFor(() => document.querySelector('.hot-mask') && /正在检查更新/.test(document.querySelector('.hot-mask').textContent), 1000);
    const firstMask = document.querySelector('.hot-mask');
    await waitFor(() => document.querySelector('.hot-mask') && /发现新版本 v0\.6\.8/.test(document.querySelector('.hot-mask').textContent), 1000);
    const masks = dom.window.document.querySelectorAll('.hot-mask');
    assert.strictEqual(masks.length, 1, '检查中到结果应始终只有一个遮罩');
    assert.strictEqual(masks[0], firstMask, '应复用同一个遮罩节点');
    masks[0].querySelector('button[data-hot="later"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const res = await p;
    assert.strictEqual(res.status, 'available');
    assert.strictEqual(res.dismissed, true);
    assert.strictEqual(dom.window.document.querySelector('.hot-mask'), null);
  } finally {
    global.fetch = origFetch;
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    if (prevCX === undefined) delete global.CX; else global.CX = prevCX;
    try { dom.window.close(); } catch (e) {}
  }
});

test('弹框复用（DOM）：用户提前关掉检查中弹框时，等关闭落地后再开结果弹框', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
  const prevDoc = global.document;
  const prevCX = global.CX;
  global.document = dom.window.document;
  delete global.CX;
  const html = '<html>new</html>';
  const manifest = {
    schema: 1, app: 'sg', version: '0.6.8',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.6.8', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const releaseText = JSON.stringify(release);
  let resolveRelease;
  const releasePending = new Promise((r) => { resolveRelease = r; });
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/release.json')) return releasePending;
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    return { ok: false, status: 404 };
  };
  global.location = { origin: 'https://example.com', reload() {} };
  function waitFor(fn, ms) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      (function tick() {
        let v = false;
        try { v = !!fn(); } catch (e) {}
        if (v) return resolve();
        if (Date.now() - t0 > ms) return reject(new Error('waitFor timeout'));
        setTimeout(tick, 10);
      })();
    });
  }
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6', autoInit: false });
    const p = hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    await waitFor(() => document.querySelector('.hot-mask'), 1000);
    document.querySelector('.hot-mask button[data-hot="close"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(document.querySelector('.hot-mask'), null, '检查中弹框应已关闭');
    resolveRelease({ ok: true, status: 200, text: async () => releaseText });
    await waitFor(() => document.querySelector('.hot-mask') && /发现新版本 v0\.6\.8/.test(document.querySelector('.hot-mask').textContent), 2000);
    document.querySelector('.hot-mask button[data-hot="later"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const res = await p;
    assert.strictEqual(res.status, 'available');
    assert.strictEqual(dom.window.document.querySelector('.hot-mask'), null);
  } finally {
    global.fetch = origFetch;
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    if (prevCX === undefined) delete global.CX; else global.CX = prevCX;
    try { dom.window.close(); } catch (e) {}
  }
});

function makeStartupWaitFor() {
  return function waitFor(fn, ms) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      (function tick() {
        let v = false;
        try { v = !!fn(); } catch (e) {}
        if (v) return resolve();
        if (Date.now() - t0 > (ms || 800)) return reject(new Error('waitFor timeout'));
        setTimeout(tick, 10);
      })();
    });
  };
}

test('新基础包首启检查（原生）：忽略自动检查开关，有更新直接弹确认框；选稍后记录 dismissed', async () => {
  const html = '<html>new</html>';
  const manifest = {
    schema: 1, app: 'sg', version: '0.8.3',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  };
  const manifestText = JSON.stringify(manifest);
  const release = {
    schema: 1, app: 'sg', version: '0.8.3', baseLine: '0.8',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const releaseText = JSON.stringify(release);
  let releaseFetches = 0;
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/release.json')) { releaseFetches++; return { ok: true, status: 200, text: async () => releaseText }; }
    if (u.includes('hot/manifest.json')) return { ok: true, status: 200, text: async () => manifestText };
    return { ok: false, status: 404 };
  };
  global.Capacitor = {
    Plugins: {
      HotUpdate: {
        getInfo: async () => ({
          baseVersion: '0.8.0', baseLine: '0.8', activeVersion: '', previousVersion: '',
          pendingVersion: '', bootPending: false, fromBaseSupported: true
        }),
        readLocalManifest: async () => ({}),
        markBootOk: async () => ({}),
        cleanup: async () => ({}),
        rollback: async () => ({}),
        activate: async () => ({}),
        discardStage: async () => ({}),
        beginStage: async () => ({}),
        writeStageFile: async () => ({}),
        commit: async () => ({})
      }
    }
  };
  const waitFor = makeStartupWaitFor();
  const opens = installDialogHost((h) => (/发现新版本 v0\.8\.3/.test(h) && /data-hot="later"/.test(h)) ? 'later' : null);
  try {
    const hot = loadModule({
      platform: 'android', app: 'sg', version: '0.8.0', baseLine: '0.8',
      baseUrl: 'https://example.com/', autoCheckDefault: false,
      autoDelayMs: 10, bootSettleMs: 5, cleanupDelayMs: 10, cleanupRetryMs: 5,
      fetchTimeoutMs: 2000
    });
    global.localStorage.setItem('hot_auto_check_update', '0');
    global.localStorage.setItem('hot_seen_base_line', '0.7');
    await hot._internal.init();
    await waitFor(() => global.localStorage.getItem('hot_dismissed_version') === '0.8.3', 1200);
    assert.strictEqual(releaseFetches, 1, '即使自动检查关闭也应执行一次首启检查');
    assert.strictEqual(global.localStorage.getItem('hot_seen_base_line'), '0.8', '应记录已见过的 baseLine');
    assert.strictEqual(opens.length, 1, '有更新应直接弹出确认框（不额外弹检查中弹框）');
    assert.ok(/发现新版本 v0\.8\.3/.test(opens[0].html));
    assert.ok(/立即更新/.test(opens[0].html));
    assert.ok(!/正在检查更新/.test(opens[0].html), '首启检查不显示“检查中”弹框');
    assert.strictEqual(opens[0].clicked, 'later');
  } finally {
    global.fetch = origFetch;
    delete global.Capacitor;
    delete global.CX;
  }
});

test('新基础包首启检查（原生）：已是最新时静默（不弹弹框）', async () => {
  const release = {
    schema: 1, app: 'sg', version: '0.8.0', baseLine: '0.8',
    manifest: { file: 'hot/manifest.json', sha256: sha('{}'), size: 2 }
  };
  const releaseText = JSON.stringify(release);
  let releaseFetches = 0;
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/release.json')) { releaseFetches++; return { ok: true, status: 200, text: async () => releaseText }; }
    return { ok: false, status: 404 };
  };
  global.Capacitor = {
    Plugins: {
      HotUpdate: {
        getInfo: async () => ({
          baseVersion: '0.8.0', baseLine: '0.8', activeVersion: '', previousVersion: '',
          pendingVersion: '', bootPending: false, fromBaseSupported: true
        }),
        readLocalManifest: async () => ({}),
        markBootOk: async () => ({}),
        cleanup: async () => ({}),
        rollback: async () => ({}),
        activate: async () => ({}),
        discardStage: async () => ({})
      }
    }
  };
  const waitFor = makeStartupWaitFor();
  const opens = installDialogHost('confirm');
  try {
    const hot = loadModule({
      platform: 'android', app: 'sg', version: '0.8.0', baseLine: '0.8',
      baseUrl: 'https://example.com/', autoCheckDefault: false,
      autoDelayMs: 10, bootSettleMs: 5, cleanupDelayMs: 10, cleanupRetryMs: 5,
      fetchTimeoutMs: 2000
    });
    global.localStorage.setItem('hot_auto_check_update', '0');
    global.localStorage.setItem('hot_seen_base_line', '0.7');
    await hot._internal.init();
    await waitFor(() => releaseFetches >= 1, 1200);
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(releaseFetches, 1);
    assert.strictEqual(opens.length, 0, '已是最新时首启检查应静默，不弹任何弹框');
    assert.strictEqual(global.localStorage.getItem('hot_seen_base_line'), '0.8');
    assert.strictEqual(global.localStorage.getItem('hot_dismissed_version'), null);
  } finally {
    global.fetch = origFetch;
    delete global.Capacitor;
    delete global.CX;
  }
});

test('新基础包首启检查（原生）：同一基础线再次启动且自动检查关闭时不再请求', async () => {
  let releaseFetches = 0;
  const origFetch = global.fetch;
  global.fetch = async () => { releaseFetches++; return { ok: false, status: 404 }; };
  global.Capacitor = {
    Plugins: {
      HotUpdate: {
        getInfo: async () => ({
          baseVersion: '0.8.0', baseLine: '0.8', activeVersion: '', previousVersion: '',
          pendingVersion: '', bootPending: false, fromBaseSupported: true
        }),
        readLocalManifest: async () => ({}),
        markBootOk: async () => ({}),
        cleanup: async () => ({}),
        rollback: async () => ({}),
        activate: async () => ({}),
        discardStage: async () => ({})
      }
    }
  };
  installDialogHost('confirm');
  try {
    const hot = loadModule({
      platform: 'android', app: 'sg', version: '0.8.0', baseLine: '0.8',
      baseUrl: 'https://example.com/', autoCheckDefault: false,
      autoDelayMs: 10, bootSettleMs: 5, cleanupDelayMs: 10, cleanupRetryMs: 5,
      fetchTimeoutMs: 2000
    });
    global.localStorage.setItem('hot_auto_check_update', '0');
    global.localStorage.setItem('hot_seen_base_line', '0.8');
    await hot._internal.init();
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(releaseFetches, 0, '同一基础线且自动检查关闭时不应联网');
  } finally {
    global.fetch = origFetch;
    delete global.Capacitor;
    delete global.CX;
  }
});

test('新基础包首启检查：PWA 不触发该逻辑（仅原生端）', async () => {
  let releaseFetches = 0;
  const origFetch = global.fetch;
  global.fetch = async () => { releaseFetches++; return { ok: false, status: 404 }; };
  installDialogHost('confirm');
  try {
    const hot = loadModule({
      platform: 'web', app: 'sg', version: '0.8.0', baseLine: '0.8',
      autoCheckDefault: false, autoDelayMs: 10, bootSettleMs: 5,
      cleanupDelayMs: 10, cleanupRetryMs: 5, fetchTimeoutMs: 2000
    });
    global.location = { origin: 'https://example.com', reload() {} };
    global.localStorage.setItem('hot_auto_check_update', '0');
    global.localStorage.setItem('hot_seen_base_line', '0.7');
    await hot._internal.init();
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(releaseFetches, 0, 'PWA 不触发新基础包首启检查');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});