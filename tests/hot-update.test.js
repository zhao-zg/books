'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createHash } = require('node:crypto');

const MODULE_PATH = require.resolve('../src/static/js/shared/hot-update.js');

const TEST_DEV_APPS = {
  sg: { repo: 'zhao-zg/sg', branch: 'dev-site', tag: 'dev', apk: 'Hymn-dev.apk' },
  bible: { repo: 'zhao-zg/bible', branch: 'dev-site', tag: 'dev', apk: 'bible-dev.apk' },
  cx: { repo: 'zhao-zg/cx', branch: 'dev-site', tag: 'dev', apk: 'TeHui-dev.apk' },
  books: { repo: 'zhao-zg/books', branch: 'dev-site', tag: 'dev', apk: 'Books-dev.apk' }
};

// 模拟构建期 Python dev_channel_config 生成的开发版地址配置（仅测试辅助，不进入源码）
function buildTestDevConfig(app, mirrors) {
  const base = TEST_DEV_APPS[app];
  if (!base) return null;
  const ms = (mirrors || []).map((m) => String(m || '').trim()).filter(Boolean).map((m) => (m.endsWith('/') ? m : m + '/'));
  const raw = 'https://raw.githubusercontent.com/' + base.repo + '/' + base.branch + '/';
  const gh = 'https://github.com/' + base.repo + '/releases/download/' + base.tag + '/';
  const meta = gh + 'dev-apk.json';
  const apk = gh + base.apk;
  return {
    repo: base.repo, branch: base.branch, tag: base.tag, apk: base.apk, mirrors: ms,
    hotBaseUrls: [raw].concat(ms.map((m) => m + raw)),
    apkMetaUrls: [meta].concat(ms.map((m) => m + meta)),
    apkUrls: [apk].concat(ms.map((m) => m + apk)),
    apkUrl: apk
  };
}

function testRc4Bytes(data, key) {
  const s = new Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let k = 0; k < 256; k++) {
    j = (j + s[k] + key[k % key.length]) & 255;
    const t = s[k]; s[k] = s[j]; s[j] = t;
  }
  const out = Buffer.alloc(data.length);
  let a = 0; j = 0;
  for (let n = 0; n < data.length; n++) {
    a = (a + 1) & 255;
    j = (j + s[a]) & 255;
    const t = s[a]; s[a] = s[j]; s[j] = t;
    out[n] = data[n] ^ s[(s[a] + s[j]) & 255];
  }
  return out;
}

function encryptDevCfg(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const cipher = testRc4Bytes(payload, Buffer.from('tg-dev-cfg-20261228-k9', 'utf8'));
  return cipher.toString('base64');
}

// 由 Python scripts/dev_channel.py 对 sg（无镜像）实际生成，用于校验 Python↔JS RC4 加解密一致
const TEST_DEVCFG_SG_ENC = 'MJbjLG929APl//BmSIeHAA/CPPlagqyCspPI9O1dAwyb8cDZR1FYd07KZxa6ZEOdtBF3OGpkUZ2d3O6wOREw3pNexmd1VQ0lx1ZWYoHmZFO3Hso2R9cmXZ6rO7IeCrQKxLRqgO01IXK90ALLbfms616VdGZ2qxPzg/vKd5xYlf9PE1/PZQ92MW8IJVqV2GRwXdQBDBpusvHZAjUDO0sP7HlfrTZ+BMbWuD4yf52ZcwUaW0sHc8v25LITIMmmCpHIFNIpIDtECS9qLdZNoj4VOkiINaY7OJ/jZHazecv+RY1n4ruPRKiDT62/YoAahQXHp8ITOjiEIUr9HOoAc218gf3nmkn1OXgdZqmh6uVEKFnVjUduD7FUPeniC/4jpIBKygHYewUNTlJEH7C5zowGcYQLVT2yTfHDlU2oMnOz9TteWnameyVyIPAm2cq29J6jMGz3r1LUPE7p/3KRqCfITz0ZFLKxPHbQ3K9JmQy7wflZm8ZUuzv4yjJKPlU14bRuqRlyyNmueAf22duCBOw=';

function loadModule(cfg, storage) {
  const input = Object.assign({}, cfg || {});
  const noInjectedDev = input.noInjectedDev === true;
  delete input.noInjectedDev;
  delete require.cache[MODULE_PATH];
  global.__CX_HOT__ = Object.assign({
    app: 'sg',
    version: '0.6.7',
    baseLine: '0.6',
    platform: 'web',
    // jsdom 用例不得把启动检查定时器带进后续用例；启动测试显式调用 init。
    autoInit: false,
    autoCheckDefault: true
  }, input);
  global.localStorage = storage || {
    _data: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this._data, k) ? this._data[k] : null; },
    setItem(k, v) { this._data[k] = String(v); },
    removeItem(k) { delete this._data[k]; }
  };
  if (!noInjectedDev) {
    const existing = (global.CX_SERVERS && typeof global.CX_SERVERS === 'object') ? global.CX_SERVERS : {};
    const dev = buildTestDevConfig(global.__CX_HOT__.app, Array.isArray(existing.githubMirrors) ? existing.githubMirrors : []);
    if (dev) {
      // 与构建产物一致：devCfg = BASE64(RC4(JSON))，不把明文地址散落在页面其它地方
      global.CX_SERVERS = Object.assign({}, existing, {
        devCfg: encryptDevCfg(dev)
      });
    }
  }
  require(MODULE_PATH);
  return global.CXHotUpdate;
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
  // 构造清单时不能再次 loadModule，否则原生插件读取清单会重置 localStorage 和构建信息。
  return createHash('sha256').update(s).digest('hex');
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
      const rec = { html: o.html || '', clicked: null, mask: null, closed: false, progress: [] };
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
        querySelector(selector) {
          if (selector === '#hotProgressText') return { set textContent(text) { rec.progress.push(text); } };
          return null;
        },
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

function pwaFixture(version = '0.6.7') {
  const html = '<html>new</html>';
  const manifestText = JSON.stringify({
    schema: 1, app: 'sg', version,
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  });
  const release = {
    schema: 1, app: 'sg', version, baseLine: version.split('.').slice(0, 2).join('.'),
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
  const origFetch = global.fetch;
  const fetched = installFetchMock(manifestText, html, {
    onFile: () => {
      // 下载阶段正式版本桶必须还是旧内容（写入的是暂存桶）
      untouchedWhileDownloading = store.get('hot-sg-0.6.7')._map.get('https://example.com/index.html') === oldRes;
    }
  });
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const I = hot._internal;
    await I.writeHotMeta({ app: 'sg', activeVersion: '0.6.7' });
    const res = await I.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');

    // 先确认后下载：确认框给出预计下载大小与文件数，并提供“彻底重装”选项
    assert.ok(opens.length >= 1 && /预计下载/.test(opens[0].html), '应先弹出预计下载大小确认框');
    assert.ok(opens[0].html.includes('data-hot="extra"'), 'PWA 确认框应提供彻底重装选项');
    assert.ok(opens[0].html.includes('预计下载：16 B（1 个文件）'), '预计下载量/文件数应与清单一致');

    // 下载阶段写的是独立暂存桶：正式桶在下载时仍是旧内容，暂存桶确实被打开/写入
    assert.ok(openedCaches.includes('hot-sg-0.6.7-alt'), '下载阶段应使用独立暂存桶');
    assert.ok(untouchedWhileDownloading, '下载期间正式版本桶不应被改动');

    // 全量重新下载后，暂存桶原地生效，避免先删后拷中途失败破坏现有版本。
    assert.ok(fetched.some((f) => f.url.includes('index.html') && f.cache === 'no-cache'));
    assert.ok(!store.has('hot-sg-0.6.7'), '切换后只清理旧桶');
    const finalMap = store.get('hot-sg-0.6.7-alt')._map;
    const newRes = finalMap.get('https://example.com/index.html');
    assert.ok(newRes, '新版本桶应包含重新下载的 index.html');
    assert.strictEqual(await newRes.text(), html);
    assert.ok(finalMap.has('https://example.com/hot/manifest.json'), '清单应写入新版本桶');

    // 默认只清旧热更桶，保留业务/数据缓存
    assert.ok(!store.has('hot-sg-0.6.6'), '旧热更桶应清理');
    assert.ok(store.has('cx-main-0.6.7'), '默认不清理业务/数据缓存');

    const meta = await I.readHotMeta();
    assert.strictEqual(meta.activeVersion, '0.6.7');
    assert.strictEqual(meta.activeCache, 'hot-sg-0.6.7-alt');
    assert.strictEqual((await I.getAdapter().readLocalManifest()).version, '0.6.7');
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
  const origFetch = global.fetch;
  installFetchMock(manifestText, html);
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    global.localStorage.setItem('bk_pwa_version', '0.6.7');
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');
    assert.ok(!store.has('cx-main-0.6.7'), '彻底重装应清掉业务缓存');
    assert.ok(!store.has('bk-data-0.6.7'), '彻底重装应清掉安装包缓存');
    assert.ok(!store.has('hot-sg-0.6.6'));
    assert.ok(store.has('hot-sg-0.6.7-alt'));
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
  const origFetch = global.fetch;
  const fetched = installFetchMock(manifestText, '<html>new</html>', { failFile: true });
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'error');
    assert.strictEqual(fetched.filter(f => f.url.includes('index.html')).length, 2, '文件下载失败只自动重试一次');
    assert.ok(!store.has('hot-sg-0.6.7-alt'), '失败的暂存桶应被丢弃');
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
  const origFetch = global.fetch;
  const fetched = installFetchMock(manifestText, '<html>new</html>');
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'cancelled');
    assert.ok(!fetched.some((f) => f.url.includes('index.html')), '取消后不应下载文件');
    assert.ok(store.has('hot-sg-0.6.7'));
    assert.ok(!store.has('hot-sg-0.6.7-alt'));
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
    assert.ok(fetched.some((f) => f.url.includes('/index.html?v=') && new URL(f.url).searchParams.get('__hot') === '1'), 'PWA 重新下载必须明确标记为热更请求');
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

test('重新下载（PWA）：并发不超过上限，写入新桶时纠正 HTML、JS、CSS 的 text/plain 响应头', async () => {
  const files = [];
  const paths = ['index.html', 'js/app.js', 'css/app.css', 'js/f3.js', 'js/f4.js'];
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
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
      // 故意让第一个文件最后完成，验证计数而不是下标。
      await new Promise((r) => setTimeout(r, rel.path === 'index.html' ? 60 : 5));
      current--;
      done++;
      return new Response(rel.body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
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
    const progress = opens.find(o => o.html.includes('hotProgressBar')).progress;
    const counts = progress.filter(s => /^正在下载 /.test(s)).map(s => Number(s.match(/下载 (\d+)\//)[1]));
    assert.deepStrictEqual(counts, [0, 1, 2, 3, 4, 5]);
    assert.match(progress.at(-2), /校验离线资源 5\/5 · 99%/);
    assert.match(progress.at(-1), /就绪 · 100%/);
    const finalMap = store.get('hot-sg-0.6.7-alt')._map;
    for (const f of files) assert.ok(finalMap.has('https://example.com/' + f.path), `新桶应包含 ${f.path}`);
    const mime = path => finalMap.get('https://example.com/' + path).headers.get('content-type').split(';')[0];
    assert.strictEqual(mime('index.html'), 'text/html');
    assert.match(mime('js/app.js'), /^(?:application|text)\/javascript$/);
    assert.strictEqual(mime('css/app.css'), 'text/css');
    assert.ok(finalMap.has('https://example.com/hot/manifest.json'));
    assert.ok(!store.has('hot-sg-0.6.7'));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('重新下载（PWA）：提交清单写入失败时，保留当前桶，丢弃后重试一轮并成功', async () => {
  const { html, manifestText, release } = pwaFixture();
  const store = installTestCaches(['hot-meta', 'hot-sg-0.6.7']);
  const oldRes = new Response('<html>old</html>', { headers: { 'Content-Type': 'text/html' } });
  store.get('hot-sg-0.6.7')._map.set('https://example.com/index.html', oldRes);
  global.location = { origin: 'https://example.com', reload() {} };
  installDialogHost('confirm');
  const origFetch = global.fetch;
  const fetched = installFetchMock(manifestText, html);
  let failPutOnce = true;
  const origOpen = global.caches.open;
  global.caches.open = async function (name) {
    const c = await origOpen.call(global.caches, name);
    if (name === 'hot-sg-0.6.7-alt' && !c.__failWrapped) {
      const origPut = c.put.bind(c);
      c.put = async function (req, res) {
        const key = typeof req === 'string' ? req : req.url;
        if (failPutOnce && key.includes('hot/manifest.json')) {
          failPutOnce = false;
          assert.strictEqual(store.get('hot-sg-0.6.7')._map.get('https://example.com/index.html'), oldRes);
          throw new Error('模拟写入暂存清单失败');
        }
        return origPut(req, res);
      };
      c.__failWrapped = true;
    }
    return c;
  };
  try {
    const hot = loadModule({ platform: 'web', app: 'sg', version: '0.6.7', baseLine: '0.6' });
    await hot._internal.writeHotMeta({ app: 'sg', activeVersion: '0.6.7' });
    const res = await hot._internal.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' });
    assert.strictEqual(res.status, 'restarting');
    // 第一轮切换失败 → 丢弃暂存桶 → 第二轮重新下载全部文件并重新提交成功
    assert.strictEqual(fetched.filter((f) => f.url.includes('index.html')).length, 2, '切换失败后应重新下载并重试一次');
    const finalMap = store.get('hot-sg-0.6.7-alt')._map;
    const finalRes = finalMap.get('https://example.com/index.html');
    assert.ok(finalRes, '重试后正式桶应包含新文件');
    assert.strictEqual(await finalRes.text(), html);
    assert.ok(finalMap.has('https://example.com/hot/manifest.json'));
    assert.ok(!store.has('hot-sg-0.6.7'));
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
    assert.strictEqual(pmask.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '50');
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

test('新基础包首启检查：普通网页不触发原生检查或离线安装', async () => {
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
    assert.strictEqual(releaseFetches, 0);
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

function restoreGlobalsAfter(t, keys) {
  const saved = keys.map(k => [k, Object.getOwnPropertyDescriptor(global, k)]);
  t.after(() => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(global, k, desc); else delete global[k];
    }
  });
}

// 使用与浏览器一致的 Response.body、Service Worker 消息和 Cache Storage 键。
function standaloneFixture(t, options = {}) {
  restoreGlobalsAfter(t, ['navigator', 'location', 'CX', 'fetch', 'caches', 'localStorage']);
  const store = installTestCaches([]);
  const messages = [], requests = [];
  const sw = { controller: { postMessage: m => messages.push(m) } };
  Object.defineProperty(global, 'navigator', { configurable: true, value: { standalone: true, serviceWorker: sw } });
  let reloads = 0;
  global.location = { origin: 'https://example.com', reload() { reloads++; } };
  const opens = installDialogHost('later');
  const { release, html, manifestText } = pwaFixture();
  global.fetch = async (url, opts) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/hot/release.json') return new Response(JSON.stringify(release));
    if (path === '/hot/manifest.json') return new Response(manifestText);
    if (path === '/index.html') return new Response(html, { headers: { 'content-type': 'text/html' } });
    throw new Error('非预期请求 ' + path);
  };
  const hot = loadModule({ platform: 'web', autoCheckDefault: false, bootSettleMs: 1, cleanupDelayMs: 5,
    cleanupRetryMs: 5, cleanupMaxRetries: 1, fetchTimeoutMs: 1000, ...options });
  return { sw, hot, I: hot._internal, store, messages, opens, requests, release, html, manifestText, reloads: () => reloads };
}

test('PWA 独立首启：关闭自动检查仍安装，等 SW 就绪、展示进度、直接离线生效，重开不重复', async t => {
  const fx = standaloneFixture(t);
  const { I, sw, opens, requests } = fx;
  const controller = sw.controller;
  sw.controller = null;
  let ready;
  sw.ready = new Promise(resolve => { ready = resolve; });
  await I.init();
  await makeWaitFor()(() => opens.length > 0, 1000);
  assert.match(opens[0].html, /正在安装离线资源/);
  assert.deepStrictEqual(requests, []);
  sw.controller = controller;
  ready();
  // 与自动启动并发时必须共用同一次下载。
  assert.strictEqual((await I.preparePwa()).status, 'done');
  assert.deepStrictEqual(requests, ['/hot/release.json', '/hot/manifest.json', '/index.html']);
  assert.ok(opens[0].progress.some(s => /1\/1 · 95%\n16 B \/ 16 B · .*\/s/.test(s)));
  assert.match(opens[0].progress.at(-1), /离线资源已就绪 · 100%/);
  assert.strictEqual(opens[0].closed, true);
  assert.ok(fx.messages.some(msg => msg.type === 'HOT_META_CHANGED'));
  assert.strictEqual(fx.reloads(), 0);
  const meta = await I.readHotMeta();
  assert.strictEqual(meta.activeCache, 'hot-sg-0.6.7');
  assert.strictEqual(meta.bootPending, false);
  assert.strictEqual((await I.preparePwa()).status, 'installed');
  assert.strictEqual(opens.length, 1);
  assert.strictEqual(requests.length, 3);
  // 兼容没有 activeCache 字段、只按版本命名的老缓存。
  delete meta.activeCache;
  await I.writeHotMeta(meta);
  assert.strictEqual((await I.preparePwa()).status, 'installed');
  fx.store.get('hot-sg-0.6.7')._map.delete('https://example.com/index.html');
  assert.strictEqual((await I.preparePwa()).status, 'done');
  assert.strictEqual((await I.readHotMeta()).activeCache, 'hot-sg-0.6.7-alt');
  assert.strictEqual(requests.length, 6, '资源缺失后应重新安装');
});

test('PWA 首装：接收大文件时显示字节进度，可中途取消，不写完成标记', async t => {
  const { I, hot, html, store, opens } = standaloneFixture(t);
  const fetch = global.fetch;
  let aborted = 0;
  global.fetch = async (url, opts) => {
    if (!url.includes('/index.html?')) return fetch(url, opts);
    return new Response(new ReadableStream({ start(controller) {
      opts.signal.addEventListener('abort', () => { aborted++; controller.error(new Error('取消')); });
      setTimeout(() => controller.enqueue(Buffer.from(html.slice(0, 8))), 100);
    } }));
  };
  const task = I.preparePwa();
  await makeWaitFor()(() => opens[0]?.progress.some(s => /0\/1 · 48%\n8 B \/ 16 B/.test(s)), 1500);
  assert.strictEqual(hot.cancel(), true);
  assert.strictEqual((await task).status, 'cancelled');
  assert.strictEqual(aborted, 1);
  assert.strictEqual(await I.readHotMeta(), null);
  assert.ok(!store.has('hot-sg-0.6.7'));
  assert.strictEqual(opens.length, 1);
  assert.ok(!opens[0].progress.some(s => s.includes('100%')));
});

test('PWA 首装：断流超时只重试一次，允许稍后重试且不会误报成功', async t => {
  const { I, opens, store } = standaloneFixture(t, { fetchTimeoutMs: 50 });
  const fetch = global.fetch;
  let attempts = 0;
  global.fetch = async (url, opts) => {
    if (!url.includes('/index.html?')) return fetch(url, opts);
    attempts++;
    return new Response(new ReadableStream({ start(controller) {
      opts.signal.addEventListener('abort', () => controller.error(new Error('超时')));
    } }));
  };
  assert.strictEqual((await I.preparePwa()).status, 'error');
  assert.strictEqual(attempts, 2);
  assert.match(opens[1].html, /请求超时/);
  assert.match(opens[1].html, /重试/);
  assert.strictEqual(await I.readHotMeta(), null);
  assert.ok(!store.has('hot-sg-0.6.7'));
  assert.ok(!opens[0].progress.some(s => s.includes('100%')));
});

test('PWA 重装：提交元数据持续失败，不删除旧版，不提前显示 100%', async t => {
  const { I, opens, store, release } = standaloneFixture(t);
  const active = 'hot-sg-0.6.7-alt';
  await I.writeHotMeta({ app: 'sg', activeVersion: '0.6.7', activeCache: active });
  await (await global.caches.open(active)).put('https://example.com/index.html', new Response('旧版'));
  store.get('hot-meta').put = async () => { throw new Error('元数据不可写'); };
  const res = await I.reapplyUpdate('https://example.com/', release, { activeVersion: '0.6.7' }, { skipConfirm: true });
  assert.strictEqual(res.status, 'error');
  assert.strictEqual((await I.readHotMeta()).activeCache, active);
  assert.strictEqual(await (await store.get(active).match('https://example.com/index.html')).text(), '旧版');
  assert.ok(!store.has('hot-sg-0.6.7'));
  assert.ok(!opens[0].progress.some(s => s.includes('100%')));
});

test('PWA 增量更新：从备用桶复用未变内容，延迟重启可离线生效，回滚保留正确的桶', async t => {
  const { I, store, requests, opens, html } = standaloneFixture(t);
  const old = 'hot-sg-0.6.7-alt';
  const cache = await global.caches.open(old);
  const js = 'window.offline = 1;';
  const same = { path: 'js/app.js', size: js.length, sha256: sha(js) };
  const manifest = { schema: 1, app: 'sg', version: '0.6.8', files: [same, { path: 'index.html', size: html.length, sha256: sha(html) }] };
  await cache.put('https://example.com/js/app.js', new Response(js));
  await cache.put('https://example.com/index.html', new Response('old'));
  await cache.put('https://example.com/hot/manifest.json', new Response(JSON.stringify({ ...manifest, version: '0.6.7',
    files: [same, { path: 'index.html', size: 3, sha256: sha('old') }] })));
  await I.writeHotMeta({ app: 'sg', activeVersion: '0.6.7', activeCache: old });
  const ap = I.getAdapter();
  const diff = I.computeDiff(await ap.readLocalManifest(), manifest, '0.6.7');
  const res = await I.performUpdate('https://example.com/', { version: '0.6.8' }, manifest, diff, await ap.getState());
  assert.strictEqual(res.status, 'done');
  assert.deepStrictEqual(requests, ['/index.html']);
  const reused = await store.get('hot-sg-0.6.8').match('https://example.com/js/app.js');
  assert.match(reused.headers.get('content-type'), /^(?:application|text)\/javascript\b/, '复用的旧缓存也要纠正 text/plain');
  assert.match(opens[0].progress[0], /复用本地资源 1\/1 · 10%/);
  assert.match(opens[0].progress[1], /正在下载 0\/1 · 10%/);
  assert.strictEqual((await I.readHotMeta()).activeCache, old);
  await I.init();
  assert.strictEqual((await I.readHotMeta()).activeVersion, '0.6.8');
  await ap.cleanup();
  assert.ok(store.has(old));
  await ap.rollback();
  assert.strictEqual((await I.readHotMeta()).activeCache, old);
  assert.strictEqual((await I.preparePwa()).status, 'installed');
});

// ===========================================================================
// 开发版通道（GitHub 打包开发版：热更 + 安装包，隐藏入口：连点标题 10 下）
// ===========================================================================

function devReleaseFixture(overrides) {
  const html = '<html>dev</html>';
  const manifest = {
    schema: 1, app: 'sg', version: overrides?.version || '0.6.1045-dev.45.b4f032c9',
    files: [{ path: 'index.html', sha256: sha(html), size: Buffer.byteLength(html) }]
  };
  const manifestText = JSON.stringify(manifest);
  const release = Object.assign({
    schema: 1, app: 'sg', channel: 'dev', version: manifest.version, baseLine: '0.6',
    buildId: 45, commit: 'b4f032c9', builtAt: '2026-12-28T08:00:00Z',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  }, overrides || {});
  const releaseText = JSON.stringify(release);
  const apkMeta = {
    schema: 1, app: 'sg', channel: 'dev', version: '0.6.1045-dev.45.b4f032c9',
    versionCode: 61045, baseLine: '0.6', buildId: 45, commit: 'b4f032c9',
    builtAt: '2026-12-28T08:10:00Z', file: 'Hymn-dev.apk', size: 123456, sha256: 'a'.repeat(64)
  };
  return {
    html, manifest, manifestText, release, releaseText,
    apkMeta, apkMetaText: JSON.stringify(apkMeta)
  };
}

function devFetchMock(fx, extra) {
  const fetched = [];
  global.fetch = async (url) => {
    const u = String(url);
    fetched.push(u);
    if (extra && typeof extra.onUrl === 'function') {
      const r = extra.onUrl(u);
      if (r) return r;
    }
    if (u.includes('raw.githubusercontent.com/zhao-zg/sg/dev-site/hot/release.json')) {
      return { ok: true, status: 200, text: async () => fx.releaseText };
    }
    if (u.includes('dev-site/hot/manifest.json')) {
      return { ok: true, status: 200, text: async () => fx.manifestText };
    }
    if (u.includes('dev-site/index.html')) {
      const buf = Buffer.from(fx.html, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'text/html' } };
    }
    if (u.includes('/releases/download/dev/dev-apk.json')) {
      return { ok: true, status: 200, text: async () => fx.apkMetaText };
    }
    return { ok: false, status: 404 };
  };
  return fetched;
}

function makeNativePluginMock(state, calls) {
  const st = Object.assign({
    baseVersion: '0.6.7', baseLine: '0.6', activeVersion: '0.6.7', previousVersion: '',
    pendingVersion: '', bootPending: false, fromBaseSupported: true, apkVersionCode: 60007
  }, state || {});
  const push = (name, args) => { if (calls) calls.push([name, args]); };
  return {
    _state: st,
    getInfo: async () => Object.assign({}, st),
    readLocalManifest: async () => ({
      manifest: JSON.stringify({
        schema: 1, app: 'sg', version: st.baseVersion,
        files: [{ path: 'index.html', sha256: sha('<html>old</html>'), size: Buffer.byteLength('<html>old</html>') }]
      })
    }),
    beginStage: async (a) => { push('beginStage', a); return {}; },
    writeStageFile: async (a) => { push('writeStageFile', { path: a.path, version: a.version }); return {}; },
    commit: async (a) => { push('commit', a); st.pendingVersion = a.version; return {}; },
    activate: async (a) => { push('activate', a); st.activeVersion = a.version; st.pendingVersion = ''; return {}; },
    discardStage: async (a) => { push('discardStage', a); return {}; },
    markBootOk: async () => ({}),
    cleanup: async () => ({}),
    rollback: async () => ({})
  };
}

function makeWaitFor() {
  return function waitFor(fn, ms) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      (function tick() {
        let v = false;
        try { v = !!fn(); } catch (e) {}
        if (v) return resolve();
        if (Date.now() - t0 > (ms || 2000)) return reject(new Error('waitFor timeout'));
        setTimeout(tick, 10);
      })();
    });
  };
}

function nativeDevFixture(t, state, options = {}) {
  restoreGlobalsAfter(t, ['document', 'CX', 'CX_SERVERS', 'BK_SERVERS', 'Capacitor', 'AppUpdate', 'fetch',
    'localStorage', '__CX_HOT__', 'CXHotUpdate']);
  delete global.CX;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const calls = [], downloads = [];
  const plugin = makeNativePluginMock(state, calls);
  global.Capacitor = { Plugins: { HotUpdate: plugin } };
  global.AppUpdate = { downloadDevApk(meta) { downloads.push(meta); } };
  const fx = options.dev || devReleaseFixture();
  const stable = options.stable || pwaFixture();
  const fetched = devFetchMock(fx, { onUrl(url) {
    if (url.startsWith('https://example.com/hot/release.json')) return new Response(JSON.stringify(stable.release));
    if (url.startsWith('https://example.com/hot/manifest.json')) return new Response(stable.manifestText);
    return options.onUrl?.(url);
  } });
  const hot = loadModule({ platform: 'android', version: plugin._state.activeVersion, baseLine: plugin._state.baseLine,
    baseUrl: 'https://example.com/', commit: options.commit, autoCheckDefault: false, bootSettleMs: 1, cleanupDelayMs: 1 });
  async function openPanel({ collapseWhileChecking = false } = {}) {
    const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
    t.after(() => dom.window.close());
    const doc = global.document = dom.window.document;
    hot.dev.setUnlocked(true);
    const check = hot.checkForUpdates({ manual: true });
    if (collapseWhileChecking) doc.querySelector('[data-hot-checking] [data-dev="toggle"]').click();
    await makeWaitFor()(() => doc.querySelector('[data-hot="confirm"]') && doc.querySelector('.hot-dev-zone'));
    return { check, doc, zone: doc.querySelector('.hot-dev-zone') };
  }
  return { hot, plugin, calls, downloads, fetched, openPanel };
}

test('包更弹框显示实际运行的热更版本（0.8.6），不把安装包版本 0.8.0 当成当前版本', async () => {
  const manifestText = JSON.stringify({
    schema: 1, app: 'sg', version: '0.9.0',
    files: [{ path: 'index.html', sha256: sha('<html>0.9</html>'), size: Buffer.byteLength('<html>0.9</html>') }]
  });
  const release = {
    schema: 1, app: 'sg', version: '0.9.0', baseLine: '0.9', minBase: '0.9',
    manifest: { file: 'hot/manifest.json', sha256: sha(manifestText), size: Buffer.byteLength(manifestText) }
  };
  const releaseText = JSON.stringify(release);
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('hot/release.json')) return { ok: true, status: 200, text: async () => releaseText };
    if (u.includes('version.json')) return { ok: true, status: 200, text: async () => JSON.stringify({ version: '0.9.0', apk_version: '0.9.0', apk_size: 1234567 }) };
    return { ok: false, status: 404 };
  };
  global.Capacitor = { Plugins: { HotUpdate: makeNativePluginMock({ baseVersion: '0.8.0', baseLine: '0.8', activeVersion: '0.8.6' }) } };
  const opens = installDialogHost((html) => (/需要更新安装包/.test(html) ? 'later' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: '0.8.6', baseLine: '0.8', autoInit: false, baseUrl: 'https://example.com/' });
    const res = await hot.checkForUpdates({ manual: true, statusEl: { textContent: '' } });
    assert.strictEqual(res.status, 'base');
    assert.strictEqual(res.action, 'later');
    const baseDialog = opens.find((o) => /需要更新安装包/.test(o.html));
    assert.ok(baseDialog, '应弹出包更提示弹框');
    assert.ok(baseDialog.html.indexOf('当前版本：v0.8.6（安装包 0.8）') >= 0, '当前版本应显示实际运行的热更版本 0.8.6');
    assert.ok(baseDialog.html.indexOf('当前安装包：0.8') < 0, '不能只显示安装包版本，让人误以为版本先退回 0.8.0');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('开发通道配置：地址加密写入 devCfg（RC4+BASE64）并由客户端解密，源码不含明文地址', () => {
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;

  // 1) 未注入 devCfg 时不兜底任何地址；源码不含四端仓库地址与 APK 文件名（地址只在加密 devCfg 中）
  const bare = loadModule({ app: 'cx', version: '1.7.1', baseLine: '1.7', platform: 'android', noInjectedDev: true });
  assert.strictEqual(bare._internal.devChannelConfig(), null, '未注入 devCfg 时不得从代码中兜底出地址');
  const src = require('node:fs').readFileSync(MODULE_PATH, 'utf8');
  assert.ok(!/raw\.githubusercontent\.com|github\.com/.test(src), '源码不得含 GitHub 地址拼装/地址模板');
  assert.ok(!/github\.com\/zhao-zg/.test(src), '源码不得含开发版 Release 地址');
  assert.ok(!/TeHui-dev\.apk|Hymn-dev\.apk|bible-dev\.apk|Books-dev\.apk/.test(src), '源码不得含各端开发 APK 文件名');
  assert.ok(/DEV_CFG_KEY/.test(src), '应通过口令加密 devCfg');

  // 2) Python 构建产物夹具（RC4(JSON, DEV_CFG_KEY) + BASE64）能被 JS 正确解密，验证 Python↔JS 加解密一致
  global.CX_SERVERS = { devCfg: TEST_DEVCFG_SG_ENC };
  const hs = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6', noInjectedDev: true });
  const cs = hs._internal.devChannelConfig();
  assert.strictEqual(cs.repo, 'zhao-zg/sg');
  assert.strictEqual(cs.apkName, 'Hymn-dev.apk');
  assert.strictEqual(cs.hotBaseUrls[0], 'https://raw.githubusercontent.com/zhao-zg/sg/dev-site/');
  assert.strictEqual(cs.apkUrl, 'https://github.com/zhao-zg/sg/releases/download/dev/Hymn-dev.apk');
  assert.ok(!JSON.stringify(cs).includes('\ufffd'), '解密后中文/URL 不应乱码');
  assert.strictEqual(Buffer.from(TEST_DEVCFG_SG_ENC, 'base64').toString('utf8').includes('zhao-zg'), false, '明文 BASE64 中不含仓库地址（确为加密）');

  // 3) CX_SERVERS.devCfg：加密形态（支持镜像前缀）
  const mirrors = ['https://gh-proxy.com/', 'https://ghproxy.net'];
  const devObj = buildTestDevConfig('cx', mirrors);
  global.CX_SERVERS = { githubMirrors: mirrors, devCfg: encryptDevCfg(devObj) };
  const hot = loadModule({ app: 'cx', version: '1.7.1', baseLine: '1.7', platform: 'android', noInjectedDev: true });
  const cfg = hot._internal.devChannelConfig();
  assert.strictEqual(cfg.repo, 'zhao-zg/cx');
  assert.strictEqual(cfg.branch, 'dev-site');
  assert.strictEqual(cfg.apkName, 'TeHui-dev.apk');
  assert.strictEqual(cfg.hotBaseUrls[0], 'https://raw.githubusercontent.com/zhao-zg/cx/dev-site/');
  assert.ok(cfg.hotBaseUrls.includes('https://gh-proxy.com/https://raw.githubusercontent.com/zhao-zg/cx/dev-site/'));
  assert.strictEqual(cfg.apkMetaUrls[0], 'https://github.com/zhao-zg/cx/releases/download/dev/dev-apk.json');
  assert.ok(cfg.apkMetaUrls.includes('https://gh-proxy.com/https://github.com/zhao-zg/cx/releases/download/dev/dev-apk.json'));
  assert.strictEqual(cfg.apkUrl, 'https://github.com/zhao-zg/cx/releases/download/dev/TeHui-dev.apk');
  assert.deepStrictEqual(cfg.mirrors, ['https://gh-proxy.com/', 'https://ghproxy.net/']);

  // 4) BK_SERVERS.devCfg：books remote-config 运行时为加密字符串；同时兼容历史明文 JSON
  delete global.CX_SERVERS;
  const booksDev = buildTestDevConfig('books', ['https://gh-proxy.com/']);
  global.BK_SERVERS = { devCfg: encryptDevCfg(booksDev) };
  const hb = loadModule({ app: 'books', platform: 'web', noInjectedDev: true });
  const cb = hb._internal.devChannelConfig();
  assert.strictEqual(cb.repo, 'zhao-zg/books');
  assert.strictEqual(cb.apkName, 'Books-dev.apk');
  assert.ok(cb.apkUrls.includes('https://gh-proxy.com/https://github.com/zhao-zg/books/releases/download/dev/Books-dev.apk'));
  global.BK_SERVERS = { devCfg: JSON.stringify(booksDev) };
  const hb2 = loadModule({ app: 'books', platform: 'web', noInjectedDev: true });
  assert.strictEqual(hb2._internal.devChannelConfig().apkName, 'Books-dev.apk', '兼容明文 JSON devCfg');

  // 5) 四端映射（经注入加密 devCfg，不依赖 hot-update.js 源码常量）
  delete global.BK_SERVERS;
  for (const row of [
    ['sg', 'zhao-zg/sg', 'Hymn-dev.apk'],
    ['bible', 'zhao-zg/bible', 'bible-dev.apk'],
    ['cx', 'zhao-zg/cx', 'TeHui-dev.apk'],
    ['books', 'zhao-zg/books', 'Books-dev.apk']
  ]) {
    delete global.CX_SERVERS;
    const h = loadModule({ app: row[0], platform: 'web' });
    const c = h._internal.devChannelConfig();
    assert.strictEqual(c.repo, row[1]);
    assert.strictEqual(c.apkName, row[2]);
  }

  // 6) __CX_HOT__.dev 覆盖优先（测试/特殊构建）
  delete global.CX_SERVERS;
  const h2 = loadModule({
    app: 'sg', platform: 'web', noInjectedDev: true,
    dev: {
      repo: 'me/sg', branch: 'dev-x', tag: 'devtag', apk: 'x.apk', mirrors: [],
      hotBaseUrls: ['https://a.example/'], apkMetaUrls: ['https://b.example/meta.json'],
      apkUrls: ['https://c.example/x.apk']
    }
  });
  const c2 = h2._internal.devChannelConfig();
  assert.strictEqual(c2.hotBaseUrls[0], 'https://a.example/');
  assert.strictEqual(c2.apkMetaUrls[0], 'https://b.example/meta.json');
  assert.strictEqual(c2.apkUrl, 'https://c.example/x.apk', '客户端只使用显式提供的 URL 列表，不自行拼装地址');
  // 仅给 repo 字段不再兜底：永远不从客户端代码推导地址
  delete global.CX_SERVERS;
  const h3 = loadModule({ app: 'sg', platform: 'web', noInjectedDev: true, dev: { repo: 'me/sg', branch: 'dev-x', tag: 'devtag', apk: 'x.apk' } });
  assert.strictEqual(h3._internal.devChannelConfig(), null, '缺少 URL 列表时不得由 repo 拼装地址');

  // 7) devCfg 不污染正式通道 baseUrls（原生 getBaseUrls 递归收集 CX_SERVERS 时不应把加密串当 URL）
  global.CX_SERVERS = { devCfg: encryptDevCfg(devObj) };
  const hn = loadModule({ app: 'cx', platform: 'android', version: '1.7.1', baseLine: '1.7', noInjectedDev: true });
  const baseUrls = hn._internal.getBaseUrls();
  assert.deepStrictEqual(baseUrls, [], 'devCfg 不得进入正式通道 baseUrls');
  delete global.CX_SERVERS;
});

test('开发版校验：validateDevRelease / validateDevApkMeta 拒绝缺字段与不匹配', () => {
  const I = loadModule({ app: 'sg' })._internal;
  const fx = devReleaseFixture();
  const rel = JSON.parse(fx.releaseText);
  assert.strictEqual(I.validateDevRelease(I.validateRelease(rel, 'sg')), rel);

  for (const mut of [
    { channel: undefined }, { buildId: 0 }, { buildId: '45' }, { commit: 'zz' },
    { version: '0.7.1045-dev.45.b4f032c9', baseLine: '0.6' }
  ]) {
    const r = JSON.parse(fx.releaseText);
    Object.assign(r, mut);
    if (mut.channel === undefined) delete r.channel;
    assert.throws(() => I.validateDevRelease(r), '应拒绝: ' + JSON.stringify(mut));
  }

  assert.strictEqual(I.validateDevApkMeta(Object.assign({}, fx.apkMeta)).versionCode, 61045);
  for (const mut of [
    { schema: 2 }, { app: 'cx' }, { channel: 'stable' }, { version: 'x' }, { versionCode: 0 },
    { baseLine: '1' }, { baseLine: '0.7' }, { versionCode: 601045 }, { version: '0.6.1045' },
    { buildId: -1 }, { commit: '12' }, { size: 0 }, { size: 1.5 }, { sha256: '123' }, { file: 'x.zip' },
    { file: '../other.apk' }, { file: 'dir\\other.apk' }, { file: 'dir/x.apk' }, { file: 'dir\\x.apk' }, { file: 'dir%2Fx.apk' }
  ]) {
    assert.throws(() => I.validateDevApkMeta(Object.assign({}, fx.apkMeta, mut)), '应拒绝: ' + JSON.stringify(mut));
  }
});

test('开发版拉取：raw 失败回退镜像；全部失败给出 HTTP 404', async () => {
  const fx = devReleaseFixture();
  const origFetch = global.fetch;
  const calls = [];
  global.CX_SERVERS = { githubMirrors: ['https://gh-proxy.com/'] };
  global.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://gh-proxy.com/') && u.includes('hot/release.json')) {
      return { ok: true, status: 200, text: async () => fx.releaseText };
    }
    if (u.startsWith('https://gh-proxy.com/') && u.includes('dev-apk.json')) {
      return { ok: true, status: 200, text: async () => fx.apkMetaText };
    }
    return { ok: false, status: 404 };
  };
  try {
    const hot = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6' });
    const rel = await hot._internal.fetchDevRelease();
    assert.strictEqual(rel.release.version, '0.6.1045-dev.45.b4f032c9');
    assert.strictEqual(rel.base, 'https://gh-proxy.com/https://raw.githubusercontent.com/zhao-zg/sg/dev-site/');
    assert.ok(calls[0].startsWith('https://raw.githubusercontent.com/zhao-zg/sg/dev-site/hot/release.json'));
    const meta = await hot._internal.fetchDevApkMeta();
    assert.strictEqual(meta.meta.versionCode, 61045);
    assert.ok(meta.url.startsWith('https://gh-proxy.com/https://github.com/zhao-zg/sg/releases/download/dev/'));
    global.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ ...fx.apkMeta, file: 'other.apk' }) });
    await assert.rejects(() => hot._internal.fetchDevApkMeta(), /文件名不匹配/);
  } finally {
    global.fetch = origFetch;
    delete global.CX_SERVERS;
  }

  global.fetch = async () => ({ ok: false, status: 404 });
  try {
    const hot2 = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', dev: { mirrors: [] } });
    await assert.rejects(() => hot2._internal.fetchDevApkMeta(), /HTTP 404/);
  } finally {
    global.fetch = origFetch;
  }
});

test('开发版元数据：返回响应头后仍能超时和取消，不会一直等待正文', async t => {
  restoreGlobalsAfter(t, ['fetch', 'CX_SERVERS', 'localStorage', '__CX_HOT__', 'CXHotUpdate']);
  delete global.CX_SERVERS;
  const I = loadModule({ fetchTimeoutMs: 50 })._internal;
  const ctrl = new AbortController();
  const signals = [];
  global.fetch = async (url, options) => ({ ok: true, text() {
    signals.push(options.signal);
    if (url.includes('dev-apk.json')) ctrl.abort();
    return new Promise(() => {});
  } });
  await assert.rejects(I.fetchDevRelease(), /请求超时/);
  await assert.rejects(I.fetchDevApkMeta(ctrl.signal), { code: 'CANCELLED' });
  assert.deepStrictEqual(signals.map(signal => signal.aborted), [true, true]);
});

test('开发版状态：解锁开关、安装记录与启动对账', () => {
  const I = loadModule({ app: 'sg' })._internal;
  assert.strictEqual(I.isDevUnlocked(), false);
  I.setDevUnlocked(true);
  assert.strictEqual(I.isDevUnlocked(), true);
  I.setDevInstalled({ version: '0.6.1045-dev.45.b4f032c9', buildId: 45, commit: 'b4f032c9' });
  assert.strictEqual(I.getDevInstalled().version, '0.6.1045-dev.45.b4f032c9');
  assert.strictEqual(I.reconcileDevInstalled({ activeVersion: '0.6.7', pendingVersion: '' }), null);
  assert.strictEqual(I.getDevInstalled(), null, 'activeVersion 不一致应清除开发版记录');
  I.setDevInstalled({ version: '0.6.1045-dev.45.b4f032c9', buildId: 45, commit: 'b4f032c9' });
  assert.strictEqual(I.reconcileDevInstalled({ activeVersion: '0.6.7', pendingVersion: '0.6.1045-dev.45.b4f032c9' }), null, '待重启不等于正在运行');
  assert.strictEqual(I.getDevInstalled().version, '0.6.1045-dev.45.b4f032c9', '待生效版本匹配应保留安装记录');
  assert.ok(I.reconcileDevInstalled({ activeVersion: '0.6.1045-dev.45.b4f032c9', pendingVersion: '' }));
  assert.strictEqual(I.isDevVersionLabel('0.6.1045-dev.45.b4f032c9'), true);
  assert.strictEqual(I.isDevVersionLabel('0.6.7'), false);
});

test('原生启动：不同基线的 pending 不激活，同基线仍自动激活', async t => {
  const { hot, plugin, calls } = nativeDevFixture(t, { pendingVersion: '0.5.1007-dev.7.abcdef12' });
  global.localStorage.setItem('hot_seen_base_line', '0.6');
  await hot._internal.init();
  assert.ok(!calls.some(([op]) => op === 'activate'));
  assert.strictEqual(plugin._state.activeVersion, '0.6.7');
  plugin._state.pendingVersion = '0.6.8';
  await hot._internal.init();
  assert.deepStrictEqual(calls.filter(([op]) => op === 'activate'), [['activate', { version: '0.6.8' }]]);
});

test('原生重新热更：即使跳过确认也必须在下载清单前拒绝跨基线版本', async t => {
  const { hot, calls, fetched } = nativeDevFixture(t, { baseVersion: '0.7.0', baseLine: '0.7', activeVersion: '0.7.1', apkVersionCode: 70000 });
  installDialogHost('confirm');
  const result = await hot._internal.reapplyUpdate('https://example.com/', pwaFixture().release, await hot.getState(), { skipConfirm: true });
  assert.strictEqual(result.status, 'base-mismatch');
  assert.deepStrictEqual(fetched, [], '不应请求低基线清单或资源');
  assert.deepStrictEqual(calls, [], '不能暂存、提交或激活');
});

test('开发 APK：App.getInfo 异常不影响原生版本码；两路都读不到时不能发起安装', async t => {
  const { hot, plugin, downloads } = nativeDevFixture(t);
  global.Capacitor.Plugins.App = { getInfo: async () => { throw new Error('App 插件不可用'); } };
  installDialogHost('confirm');
  const info = await hot._internal.getInstalledApkInfo();
  assert.strictEqual(info.versionCode, 60007);
  assert.strictEqual(info.version, '0.6.7');
  delete plugin._state.apkVersionCode;
  const result = await hot.dev.installApk();
  assert.strictEqual(result.status, 'cannot-install');
  assert.deepStrictEqual(downloads, [], '不能根据页面版本猜测当前 APK 的版本码');
});

test('开发版入口（jsdom）：检查更新标题连点 10 下解锁/隐藏，开发者选项原地出现', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
  const prevDoc = global.document;
  const prevCX = global.CX;
  const origFetch = global.fetch;
  global.document = dom.window.document;
  delete global.CX;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  global.fetch = async () => ({ ok: false, status: 404 });
  function clickTitle() {
    const el = dom.window.document.querySelector('.hot-title');
    assert.ok(el, '应存在检查更新弹框标题');
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  }
  try {
    const hot = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6', autoInit: false });
    const ind = hot._internal.showCheckingDialog('检查更新');
    assert.ok(/检查更新/.test(dom.window.document.querySelector('.hot-title').textContent));
    for (let i = 0; i < 9; i++) clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), false, '9 下不应解锁');
    assert.strictEqual(dom.window.document.querySelector('.hot-dev-zone'), null);
    clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), true, '第 10 下应解锁');
    const zone = dom.window.document.querySelector('.hot-dev-zone');
    assert.ok(zone && /开发者选项/.test(zone.textContent));
    assert.strictEqual(zone.querySelector('[data-dev="hot"]').disabled, true);
    assert.match(zone.querySelector('[data-dev-line="state"]').textContent, /检查.*完成/);
    assert.strictEqual(zone.querySelector('[data-dev="refresh"]').disabled, true);
    assert.ok(zone.querySelector('[data-dev="hide"]'));
    assert.strictEqual(zone.querySelector('[data-dev="apk"]'), null, 'PWA 不显示安装包开发版');
    assert.strictEqual(dom.window.document.querySelectorAll('.hot-mask').length, 1, '解锁不应新开弹框');

    for (let i = 0; i < 10; i++) clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), false, '已解锁时再连点 10 下应隐藏');
    assert.strictEqual(dom.window.document.querySelector('.hot-dev-zone'), null);

    for (let i = 0; i < 5; i++) clickTitle();
    await new Promise((r) => setTimeout(r, 900));
    for (let i = 0; i < 9; i++) clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), false, '间隔超过 800ms 应重置计数');
    clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), true, '重置后重新累计 10 下应解锁');
    ind.close();
  } finally {
    global.fetch = origFetch;
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    if (prevCX === undefined) delete global.CX; else global.CX = prevCX;
    try { dom.window.close(); } catch (e) {}
  }
});

test('更新热更开发版（PWA）：确认→下载校验→提交→记录状态→重启生效', async () => {
  const fx = devReleaseFixture();
  installTestCaches(['hot-meta', 'hot-sg-0.6.7']);
  global.location = { origin: 'https://example.com', reload() {} };
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const origFetch = global.fetch;
  const fetched = devFetchMock(fx);
  installDialogHost((html) => {
    if (/发现开发版 v0\.6\.1045/.test(html)) return 'confirm';
    if (/开发版更新完成/.test(html)) return 'confirm';
    return null;
  });
  try {
    const hot = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6', autoInit: false });
    await hot._internal.writeHotMeta({
      app: 'sg', baseVersion: '0.6.7', baseLine: '0.6',
      activeVersion: '0.6.7', previousVersion: '', pendingVersion: ''
    });
    const res = await hot._internal.devCheckHotUpdate();
    assert.strictEqual(res.status, 'restarting');
    assert.strictEqual(res.version, fx.release.version);
    const inst = hot._internal.getDevInstalled();
    assert.ok(inst && inst.version === fx.release.version && inst.commit === 'b4f032c9');
    const meta = await hot._internal.readHotMeta();
    assert.strictEqual(meta.activeVersion, fx.release.version);
    assert.ok(fetched.some((u) => u.includes('raw.githubusercontent.com/zhao-zg/sg/dev-site/hot/release.json')));
    assert.ok(fetched.some((u) => u.includes('dev-site/index.html')));
    assert.ok(!fetched.some((u) => u.includes('api.github.com')));
    assert.ok(!fetched.some((u) => u.includes('example.com/hot/release.json')), '开发版流程不应请求正式站 release 清单');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('更新热更开发版（原生）：baseLine 匹配时走插件 staging/commit/activate', async () => {
  const fx = devReleaseFixture();
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const calls = [];
  const plugin = makeNativePluginMock({}, calls);
  global.Capacitor = { CapacitorHttp: { get: async () => ({ status: 200 }) }, Plugins: { HotUpdate: plugin } };
  const origFetch = global.fetch;
  devFetchMock(fx);
  installDialogHost((html) => {
    if (/发现开发版 v0\.6\.1045/.test(html)) return 'confirm';
    if (/开发版更新完成/.test(html)) return 'confirm';
    return null;
  });
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: '0.6.7', baseLine: '0.6', autoInit: false });
    const res = await hot._internal.devCheckHotUpdate();
    assert.strictEqual(res.status, 'restarting');
    assert.ok(calls.some((c) => c[0] === 'commit' && c[1].version === fx.release.version));
    assert.ok(calls.some((c) => c[0] === 'activate' && c[1].version === fx.release.version));
    assert.strictEqual(plugin._state.activeVersion, fx.release.version);
    assert.ok(hot._internal.getDevInstalled());
    assert.ok(calls.some((c) => c[0] === 'writeStageFile' && c[1].path === 'index.html'));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('开发版热更基线守卫（原生）：基础线不一致时拒绝并提示匹配安装包', async () => {
  const fx = devReleaseFixture();
  const origFetch = global.fetch;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const fetched = devFetchMock(fx);
  const plugin = makeNativePluginMock({ baseVersion: '0.7.0', baseLine: '0.7', activeVersion: '0.7.0', apkVersionCode: 70000 });
  global.Capacitor = { Plugins: { HotUpdate: plugin } };
  const opens = installDialogHost('confirm');
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: '0.7.0', baseLine: '0.7', autoInit: false });
    const res = await hot._internal.devCheckHotUpdate();
    assert.strictEqual(res.status, 'base-mismatch');
    assert.ok(opens.some((o) => /安装包/.test(o.html) && /0\.6/.test(o.html) && /0\.7/.test(o.html)), '提示应说明热更与安装包的两条基线');
    assert.ok(!fetched.some((u) => u.includes('dev-site/hot/manifest.json')), '基线不匹配时不应拉取清单');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('更新热更开发版（原生）：已装有同一开发版时报“已是最新”，不进入下载', async () => {
  const fx = devReleaseFixture();
  const origFetch = global.fetch;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  devFetchMock(fx);
  const plugin = makeNativePluginMock({ activeVersion: fx.release.version });
  global.Capacitor = { Plugins: { HotUpdate: plugin } };
  const opens = installDialogHost((html) => (/开发版已是最新/.test(html) ? 'close' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: '0.6.7', baseLine: '0.6', autoInit: false });
    hot._internal.setDevInstalled({ version: fx.release.version, buildId: 45, commit: 'b4f032c9' });
    const res = await hot._internal.devCheckHotUpdate();
    assert.strictEqual(res.status, 'up-to-date');
    assert.ok(opens.some((o) => /开发版已是最新/.test(o.html)));
    assert.ok(!opens.some((o) => /发现开发版 v/.test(o.html)));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('安装包开发版（原生）：拉元信息→版本号比较→确认→调用 AppUpdate.downloadDevApk', async () => {
  const fx = devReleaseFixture();
  const origFetch = global.fetch;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  global.CX_SERVERS = { githubMirrors: ['https://gh-proxy.com/'] };
  devFetchMock(fx);
  const plugin = makeNativePluginMock({ apkVersionCode: 60007 });
  global.Capacitor = {
    Plugins: {
      App: { getInfo: async () => ({ version: '0.6.7', build: '60007' }) },
      HotUpdate: plugin
    }
  };
  const downloads = [];
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  global.AppUpdate = { downloadDevApk(meta, opts) {
    downloads.push({ meta, opts });
    started();
    return new Promise(resolve => { finish = resolve; });
  } };
  const opens = installDialogHost((html) => (/发现开发版安装包/.test(html) ? 'confirm' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: '0.6.7', baseLine: '0.6', autoInit: false });
    const pending = hot._internal.devInstallApk();
    await ready;
    assert.strictEqual((await hot._internal.devInstallApk()).status, 'busy');
    finish({ status: 'done' });
    const res = await pending;
    assert.strictEqual(res.status, 'done');
    assert.strictEqual(downloads.length, 1);
    assert.strictEqual(downloads[0].meta.versionCode, 61045);
    assert.strictEqual(downloads[0].opts.url, 'https://github.com/zhao-zg/sg/releases/download/dev/Hymn-dev.apk');
    assert.deepStrictEqual(downloads[0].opts.mirrors, ['https://gh-proxy.com/']);
    assert.ok(opens.some((o) => /发现开发版安装包 v0\.6\.1045/.test(o.html) && /下载并安装/.test(o.html)));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
    delete global.AppUpdate;
    delete global.CX_SERVERS;
  }
});

test('取消安装包检查后即使收到迟到的 404 也不再弹框', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<html><head></head><body></body></html>');
  const prevDoc = global.document;
  const origFetch = global.fetch;
  global.document = dom.window.document;
  const opens = installDialogHost();
  let respond;
  global.fetch = () => new Promise(resolve => { respond = resolve; });
  try {
    const hot = loadModule({ platform: 'android' });
    const pending = hot._internal.devInstallApk();
    opens[0].click('cancel');
    respond({ ok: false, status: 404 });
    assert.strictEqual((await pending).status, 'cancelled');
    assert.ok(opens[0].closed);
    assert.strictEqual(opens.length, 1);
  } finally {
    global.fetch = origFetch;
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    delete global.CX;
    dom.window.close();
  }
});

test('安装包开发版（原生）：版本号不高于本机时拒绝覆盖安装', async () => {
  const fx = devReleaseFixture();
  const origFetch = global.fetch;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  devFetchMock(fx);
  const newerDev = '0.6.2000-dev.1000.deadbeef';
  const plugin = makeNativePluginMock({ baseVersion: newerDev, apkVersionCode: 62000 });
  global.Capacitor = {
    Plugins: {
      App: { getInfo: async () => ({ version: newerDev, build: '62000' }) },
      HotUpdate: plugin
    }
  };
  let downloads = 0;
  global.AppUpdate = { downloadDevApk() { downloads++; } };
  const opens = installDialogHost((html) => (/无法安装开发版安装包/.test(html) ? 'confirm' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: newerDev, baseLine: '0.6', autoInit: false });
    const res = await hot._internal.devInstallApk();
    assert.strictEqual(res.status, 'cannot-install');
    assert.strictEqual(downloads, 0);
    assert.ok(opens.some((o) => /无法安装开发版安装包/.test(o.html) && /不允许降级/.test(o.html)));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
    delete global.AppUpdate;
  }
});

test('安装包开发版（原生）：同一开发版安装包可“重新下载安装”', async () => {
  const fx = devReleaseFixture();
  const origFetch = global.fetch;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  devFetchMock(fx);
  const plugin = makeNativePluginMock({ baseVersion: fx.release.version, activeVersion: fx.release.version, apkVersionCode: 61045 });
  global.Capacitor = {
    Plugins: {
      App: { getInfo: async () => ({ version: fx.release.version, build: '61045' }) },
      HotUpdate: plugin
    }
  };
  const downloads = [];
  global.AppUpdate = { downloadDevApk(meta, opts) { downloads.push(meta); } };
  installDialogHost((html) => (/开发版安装包已是最新/.test(html) ? 'confirm' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: fx.release.version, baseLine: '0.6', autoInit: false });
    const res = await hot._internal.devInstallApk();
    assert.strictEqual(res.status, 'started');
    assert.strictEqual(downloads.length, 1, '确认重新下载后只应一次调用下载，不再二次确认');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
    delete global.AppUpdate;
  }
});

test('安装包开发版（PWA）：不支持并提示使用热更开发版', async () => {
  const origFetch = global.fetch;
  global.fetch = origFetch;
  const opens = installDialogHost((html) => (/暂不支持/.test(html) ? 'confirm' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6', autoInit: false });
    const res = await hot._internal.devInstallApk();
    assert.strictEqual(res.status, 'unsupported');
    assert.ok(opens.some((o) => /暂不支持/.test(o.html) && /请使用「开发热更」/.test(o.html)));
  } finally {
    delete global.CX;
  }
});

test('恢复正式版（PWA）：确认→重新下载正式版→清理开发版状态', async () => {
  const devVer = '0.6.1045-dev.45.b4f032c9';
  const stableHtml = '<html>stable</html>';
  const stableManifest = {
    schema: 1, app: 'sg', version: '0.6.7',
    files: [{ path: 'index.html', sha256: sha(stableHtml), size: Buffer.byteLength(stableHtml) }]
  };
  const stableManifestText = JSON.stringify(stableManifest);
  const stableRelease = {
    schema: 1, app: 'sg', version: '0.6.7', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(stableManifestText), size: Buffer.byteLength(stableManifestText) }
  };
  installTestCaches(['hot-meta', 'hot-sg-' + devVer]);
  global.location = { origin: 'https://example.com', reload() {} };
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('example.com/hot/release.json')) return { ok: true, status: 200, text: async () => JSON.stringify(stableRelease) };
    if (u.includes('example.com/hot/manifest.json')) return { ok: true, status: 200, text: async () => stableManifestText };
    if (u.includes('example.com/index.html')) {
      const buf = Buffer.from(stableHtml, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'text/html' } };
    }
    return { ok: false, status: 404 };
  };
  const opens = installDialogHost((html) => (/恢复正式版/.test(html) && /当前开发版热更/.test(html) ? 'confirm' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6', autoInit: false });
    await hot._internal.writeHotMeta({
      app: 'sg', baseVersion: '0.6.7', baseLine: '0.6',
      activeVersion: devVer, previousVersion: '', pendingVersion: ''
    });
    // 不写本地安装记录：仅凭 state.activeVersion 为开发版也应能恢复正式版
    assert.strictEqual(hot._internal.getDevInstalled(), null);
    const res = await hot._internal.devRestoreStable();
    assert.strictEqual(res.status, 'restarting');
    assert.strictEqual(res.version, '0.6.7');
    assert.strictEqual(hot._internal.getDevInstalled(), null, '恢复正式版成功后应清除开发版记录');
    const meta = await hot._internal.readHotMeta();
    assert.strictEqual(meta.activeVersion, '0.6.7');
    assert.ok(opens.some((o) => /当前开发版热更：v0\.6\.1045-dev\.45\.b4f032c9/.test(o.html)));
  } finally {
    global.fetch = origFetch;
    delete global.CX;
  }
});

test('开发者选项（原生）：检查中折叠，复用结果弹框后点刷新仅请求一轮', { skip: !JSDOMCtor }, async t => {
  const { openPanel, fetched } = nativeDevFixture(t);
  const { check, zone, doc } = await openPanel({ collapseWhileChecking: true });
  const toggle = zone.querySelector('[data-dev="toggle"]');
  assert.strictEqual(toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(!fetched.some(url => /dev-site|dev-apk\.json/.test(url)));
  zone.querySelector('[data-dev="refresh"]').click();
  assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true');
  await makeWaitFor()(() => zone.querySelector('[data-dev="hot"]:enabled') && zone.querySelector('[data-dev="apk"]:enabled'));
  assert.strictEqual(fetched.filter(url => url.includes('dev-site/hot/release.json')).length, 1);
  assert.strictEqual(fetched.filter(url => url.includes('dev-apk.json')).length, 1);
  doc.querySelector('[data-hot="close"]').click();
  await check;
});

test('开发者选项（原生）：APK 未返回时独立展示同源码热更，0.10.0 正式包禁装 0.9.1007 开发包', { skip: !JSDOMCtor }, async t => {
  const dev = devReleaseFixture({ version: '0.10.1009-dev.9.b4f032c9', baseLine: '0.10', buildId: 9 });
  const older = { ...dev.apkMeta, version: '0.9.1007-dev.7.abcdef12', baseLine: '0.9', buildId: 7, commit: 'abcdef12', versionCode: 91007 };
  const stable = pwaFixture('0.10.0');
  let reply;
  const apk = new Promise(resolve => { reply = resolve; });
  t.after(() => reply({ ok: false, status: 404 }));
  const { openPanel, fetched, downloads } = nativeDevFixture(t, {
    baseVersion: '0.10.0', activeVersion: '0.10.0', baseLine: '0.10', apkVersionCode: 100000
  }, { dev, stable, commit: dev.release.commit, onUrl: url => url.includes('dev-apk.json') ? apk : null });
  const { check, doc, zone } = await openPanel();
  const waitFor = makeWaitFor();
  const hotButton = zone.querySelector('[data-dev="hot"]');
  const apkButton = zone.querySelector('[data-dev="apk"]');
  await waitFor(() => !hotButton.disabled);
  assert.match(zone.querySelector('[data-dev-line="hot"]').textContent, /0\.10\.1009.*#9/);
  assert.match(zone.querySelector('[data-dev-status="hot"]').textContent, /源码相同/);
  assert.strictEqual(apkButton.disabled, true);
  reply(new Response(JSON.stringify(older)));
  await waitFor(() => /降级/.test(zone.querySelector('[data-dev-status="apk"]').textContent));
  assert.match(zone.querySelector('[data-dev-line="apk"]').textContent, /0\.9\.1007.*#7/);
  assert.strictEqual(apkButton.disabled, true);
  apkButton.click();
  assert.ok(zone.isConnected, '禁用按钮不能关闭检查结果或开始安装');
  assert.deepStrictEqual(downloads, []);
  assert.strictEqual(fetched.filter(url => url.includes('dev-site/hot/release.json')).length, 1);
  assert.strictEqual(fetched.filter(url => url.includes('dev-apk.json')).length, 1);
  doc.querySelector('[data-hot="close"]').click();
  await check;
});

test('开发者选项（原生）：热更未返回时可安装 APK，复用元数据且切换通道不忽略正式更新', { skip: !JSDOMCtor }, async t => {
  let reply;
  const release = new Promise(resolve => { reply = resolve; });
  t.after(() => reply({ ok: false, status: 404 }));
  const { openPanel, fetched, downloads } = nativeDevFixture(t, {
    baseVersion: '0.6.6', activeVersion: '0.6.6', apkVersionCode: 60006
  }, { onUrl: url => url.includes('dev-site/hot/release.json') ? release : null });
  const { check, doc, zone } = await openPanel();
  const waitFor = makeWaitFor();
  const apk = zone.querySelector('[data-dev="apk"]');
  await waitFor(() => !apk.disabled);
  assert.strictEqual(zone.querySelector('[data-dev="hot"]').disabled, true);
  assert.ok(doc.querySelector('[data-hot="later"]'), '正式版 0.6.7 有可稍后处理的更新');
  assert.ok(fetched.some(url => url.startsWith('https://example.com/hot/manifest.json')));
  apk.click();
  await waitFor(() => !zone.isConnected && doc.querySelector('[data-hot="confirm"]'));
  await check;
  assert.strictEqual(global.localStorage.getItem('hot_dismissed_version'), null);
  assert.strictEqual(downloads.length, 0, '必须先确认再下载');
  doc.querySelector('[data-hot="confirm"]').click();
  await waitFor(() => downloads.length === 1);
  assert.strictEqual(downloads[0].versionCode, 61045);
  assert.strictEqual(fetched.filter(url => url.includes('dev-site/hot/release.json')).length, 1);
  assert.strictEqual(fetched.filter(url => url.includes('dev-apk.json')).length, 1);
});

test('开发者选项（原生）：隐藏面板后可就地恢复正式版内容，关闭不会触发恢复', { skip: !JSDOMCtor }, async t => {
  const { openPanel, calls } = nativeDevFixture(t, { activeVersion: devReleaseFixture().release.version });
  const { check, zone, doc } = await openPanel();
  await makeWaitFor()(() => !zone.querySelector('[data-dev="restore"]').hidden);
  const restore = doc.querySelector('[data-hot-restore]');
  assert.strictEqual(doc.defaultView.getComputedStyle(restore).display, 'none');
  zone.querySelector('[data-dev="hide"]').click();
  assert.notStrictEqual(doc.defaultView.getComputedStyle(restore).display, 'none');
  doc.querySelector('[data-hot="close"]').click();
  await check;
  assert.deepStrictEqual(calls, []);
});

test('开发者选项（原生）：待重启版本不是当前版本，点击热更直接激活已有下载', { skip: !JSDOMCtor }, async t => {
  const dev = devReleaseFixture();
  const pendingVersion = dev.release.version;
  const { hot, openPanel, fetched, calls } = nativeDevFixture(t, { pendingVersion }, { dev });
  hot._internal.setDevInstalled({ version: pendingVersion, buildId: 45, commit: dev.release.commit });
  const { check, zone } = await openPanel();
  const button = zone.querySelector('[data-dev="hot"]');
  const waitFor = makeWaitFor();
  await waitFor(() => !button.disabled && /重启/.test(button.textContent));
  const current = zone.querySelector('[data-dev-line="state"]').textContent;
  assert.match(current, /正式版.*0\.6\.7/);
  assert.doesNotMatch(current, /0\.6\.1045/);
  assert.match(zone.querySelector('[data-dev-line="pending"]').textContent, /重启.*0\.6\.1045/);
  assert.strictEqual(zone.querySelector('[data-dev="restore"]').hidden, true);
  button.click();
  await waitFor(() => calls.some(([op]) => op === 'activate'));
  await check;
  assert.deepStrictEqual(calls, [['activate', { version: pendingVersion }]]);
  assert.ok(!fetched.some(url => /dev-site\/(hot\/manifest\.json|index\.html)/.test(url)), '待重启版本不重新拉清单或资源');
});

test('开发者选项（PWA）：在主按钮前显示，折叠再展开并点击热更不重复请求开发版信息', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
  const prevDoc = global.document;
  const prevCX = global.CX;
  global.document = dom.window.document;
  delete global.CX;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const fx = devReleaseFixture();
  const devVer = fx.release.version;
  installTestCaches(['hot-meta', 'hot-sg-0.6.7']);
  global.location = { origin: 'https://example.com', reload() {} };
  const { release: stableRelease } = pwaFixture();
  const origFetch = global.fetch;
  const fetched = devFetchMock(fx, { onUrl(url) {
    if (url.startsWith('https://example.com/hot/release.json')) return new Response(JSON.stringify(stableRelease));
  } });
  const waitFor = makeWaitFor();
  const doc = dom.window.document;
  try {
    const hot = loadModule({ app: 'sg', platform: 'web', version: '0.6.7', baseLine: '0.6', autoInit: false });
    hot._internal.setDevUnlocked(true);
    const p = hot.checkForUpdates({ manual: true });
    await waitFor(() => doc.querySelector('.hot-mask [data-hot="confirm"]') && doc.querySelector('[data-dev="hot"]:enabled'));
    const zone = doc.querySelector('.hot-dev-zone');
    const main = doc.querySelector('[data-hot="confirm"]');
    assert.ok(zone.compareDocumentPosition(main) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, '主操作应排在开发者选项后');
    assert.match(zone.querySelector('[data-dev-line="hot"]').textContent, /0\.6\.1045.*#45/);
    assert.match(zone.textContent, /b4f032c9/);
    const toggle = zone.querySelector('[data-dev="toggle"]');
    assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true');
    toggle.click();
    assert.strictEqual(toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(zone.querySelector('[data-dev="hot"]').closest('[hidden]'));
    toggle.click();
    assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(zone.querySelector('[data-dev="hot"]').closest('[hidden]'), null);
    assert.strictEqual(zone.querySelector('[data-dev="apk"]'), null, 'PWA 不显示安装包开发版按钮');
    const maskBefore = doc.querySelector('.hot-mask');
    zone.querySelector('[data-dev="hot"]').click();
    const checkRes = await p;
    assert.strictEqual(checkRes.status, 'up-to-date');
    await waitFor(() => doc.querySelector('.hot-mask [data-hot="confirm"]') && !maskBefore.isConnected);
    const confirmMask = doc.querySelector('.hot-mask');
    assert.notStrictEqual(confirmMask, maskBefore, '检查结果弹框已关闭，开发版确认框为新弹框');
    assert.match(confirmMask.textContent, /0\.6\.1045/);
    assert.strictEqual(confirmMask.querySelector('.hot-dev-zone'), null, '开发流程弹框内不再显示开发者选项区');
    confirmMask.querySelector('button[data-hot="confirm"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => doc.querySelector('.hot-mask') && /开发版更新完成/.test(doc.querySelector('.hot-mask').textContent), 2000);
    doc.querySelector('.hot-mask button[data-hot="confirm"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => {
      const inst = hot._internal.getDevInstalled();
      return inst && inst.version === devVer;
    }, 2000);
    await new Promise((r) => setTimeout(r, 120));
    const meta = await hot._internal.readHotMeta();
    assert.strictEqual(meta.activeVersion, devVer);
    assert.strictEqual(fetched.filter((u) => u.includes('dev-site/hot/release.json')).length, 1);
    assert.ok(fetched.some((u) => u.includes('dev-site/hot/manifest.json')));
    assert.ok(!fetched.some((u) => u.includes('api.github.com')));
  } finally {
    global.fetch = origFetch;
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    if (prevCX === undefined) delete global.CX; else global.CX = prevCX;
    try { dom.window.close(); } catch (e) {}
  }
});

test('CX 宿主弹框（jsdom）：cx-dialog 标题连点 10 下就地展开开发者选项区，可隐藏', { skip: !JSDOMCtor }, async () => {
  const dom = new JSDOMCtor('<!doctype html><html><head></head><body></body></html>', { url: 'https://example.com/' });
  const prevDoc = global.document;
  const prevCX = global.CX;
  const origFetch = global.fetch;
  global.document = dom.window.document;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  global.fetch = async () => ({ ok: false, status: 404 });
  global.CX = {
    backStack: { push() {}, pop() {} },
    lockOverlayScroll() { return function () {}; },
    openDialog(o) {
      const mask = dom.window.document.createElement('div');
      mask.className = 'cx-dialog-mask';
      mask.innerHTML = o.html || '';
      dom.window.document.body.appendChild(mask);
      return { mask, close() { if (mask.parentNode) mask.parentNode.removeChild(mask); if (o.onClose) o.onClose(); } };
    }
  };
  const doc = dom.window.document;
  function clickTitle() {
    const el = doc.querySelector('.cx-dialog-title');
    assert.ok(el, 'CX 宿主弹框应包含 cx-dialog-title');
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  }
  try {
    const hot = loadModule({ app: 'cx', platform: 'web', version: '1.7.1', baseLine: '1.7', autoInit: false });
    const ind = hot._internal.showCheckingDialog('检查更新');
    for (let i = 0; i < 9; i++) clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), false);
    assert.strictEqual(doc.querySelector('.cx-dialog .hot-dev-zone'), null);
    clickTitle();
    assert.strictEqual(hot._internal.isDevUnlocked(), true);
    const zone = doc.querySelector('.cx-dialog .hot-dev-zone');
    assert.ok(zone && /开发者选项/.test(zone.textContent));
    assert.ok(zone.querySelector('[data-dev="hide"]'));
    zone.querySelector('[data-dev="hide"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(hot._internal.isDevUnlocked(), false, '隐藏按钮应收起开发选项');
    assert.strictEqual(doc.querySelector('.cx-dialog .hot-dev-zone'), null);
    ind.close();
  } finally {
    global.fetch = origFetch;
    if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
    if (prevCX === undefined) delete global.CX; else global.CX = prevCX;
    try { dom.window.close(); } catch (e) {}
  }
});

test('恢复正式版（原生）：跨基线或低于 minBase 时保留开发版且不下载清单', async () => {
  const origFetch = global.fetch;
  const version = '0.6.1045-dev.45.b4f032c9';
  const calls = [];
  global.Capacitor = { Plugins: { HotUpdate: makeNativePluginMock({ activeVersion: version }, calls) } };
  installDialogHost('confirm');
  try {
    for (const baseLine of ['0.7', '0.6']) {
      const stable = { schema: 1, app: 'sg', version: baseLine + '.1', baseLine, minBase: '0.7',
        manifest: { file: 'hot/manifest.json', sha256: 'a'.repeat(64), size: 10 } };
      const urls = [];
      global.fetch = async url => {
        urls.push(String(url));
        return { ok: true, text: async () => JSON.stringify(stable) };
      };
      const hot = loadModule({ platform: 'android', baseUrl: 'https://example.com/' });
      hot._internal.setDevInstalled({ version });
      assert.strictEqual((await hot._internal.devRestoreStable()).status, 'base-mismatch');
      assert.strictEqual(hot._internal.getDevInstalled().version, version);
      assert.ok(urls.every(url => url.includes('/hot/release.json')));
      assert.ok(!calls.some(([op]) => op === 'commit' || op === 'activate'));
    }
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});

test('恢复正式版（原生）：确认后从基准包重建并切回正式版（skipConfirm 复用重新热更）', async () => {
  const devVer = '0.6.1045-dev.45.b4f032c9';
  const stableHtml = '<html>stable</html>';
  const stableManifest = {
    schema: 1, app: 'sg', version: '0.6.7',
    files: [{ path: 'index.html', sha256: sha(stableHtml), size: Buffer.byteLength(stableHtml) }]
  };
  const stableManifestText = JSON.stringify(stableManifest);
  const stableRelease = {
    schema: 1, app: 'sg', version: '0.6.7', baseLine: '0.6',
    manifest: { file: 'hot/manifest.json', sha256: sha(stableManifestText), size: Buffer.byteLength(stableManifestText) }
  };
  const origFetch = global.fetch;
  delete global.CX_SERVERS;
  delete global.BK_SERVERS;
  const calls = [];
  const plugin = makeNativePluginMock({ activeVersion: devVer, previousVersion: '', pendingVersion: '' }, calls);
  plugin._state.baseVersion = '0.6.7';
  global.Capacitor = { Plugins: { HotUpdate: plugin } };
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('https://example.com/hot/release.json')) return { ok: true, status: 200, text: async () => JSON.stringify(stableRelease) };
    if (u.includes('https://example.com/hot/manifest.json')) return { ok: true, status: 200, text: async () => stableManifestText };
    if (u.includes('https://example.com/index.html')) {
      const buf = Buffer.from(stableHtml, 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), headers: { get: () => 'text/html' } };
    }
    return { ok: false, status: 404 };
  };
  const opens = installDialogHost((html) => (/当前开发版热更/.test(html) ? 'confirm' : null));
  try {
    const hot = loadModule({ app: 'sg', platform: 'android', version: '0.6.7', baseLine: '0.6', autoInit: false, baseUrl: 'https://example.com/' });
    hot._internal.setDevInstalled({ version: devVer, buildId: 45, commit: 'b4f032c9' });
    const res = await hot._internal.devRestoreStable();
    assert.strictEqual(res.status, 'restarting');
    assert.strictEqual(res.version, '0.6.7');
    assert.strictEqual(hot._internal.getDevInstalled(), null);
    const commitCall = calls.find((c) => c[0] === 'commit');
    assert.ok(commitCall && commitCall[1].fromBase === true, '恢复正式版应走 fromBase 重建');
    assert.ok(calls.some((c) => c[0] === 'activate' && c[1].version === '0.6.7'));
    assert.ok(opens.some((o) => /当前开发版热更：v0\.6\.1045-dev\.45\.b4f032c9/.test(o.html) && /恢复正式版/.test(o.html)));
    assert.ok(!opens.some((o) => /开始重新热更/.test(o.html)), '应使用“恢复正式版”确认框，不再弹通用的重新热更确认');
  } finally {
    global.fetch = origFetch;
    delete global.CX;
    delete global.Capacitor;
  }
});
