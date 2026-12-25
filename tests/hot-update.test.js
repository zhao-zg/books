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
