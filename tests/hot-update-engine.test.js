'use strict';

const test = require('node:test');
const assert = require('node:assert');
const ContentUpdate = require('../src/static/js/shared/content-update.js');
const ShellUpdate = require('../src/static/js/shared/shell-update.js');

function textBytes(text) {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

function makeStorage() {
  return {
    version: 'seed',
    buckets: { seed: {} },
    meta: {},
    useVersion(v) {
      this.version = v || 'seed';
      if (!this.buckets[this.version]) this.buckets[this.version] = {};
    },
    getMeta(k) {
      return Promise.resolve(this.meta[k] == null ? null : JSON.parse(JSON.stringify(this.meta[k])));
    },
    setMeta(k, v) {
      this.meta[k] = JSON.parse(JSON.stringify(v));
      return Promise.resolve();
    },
    putAsset(p, bytes) {
      this.buckets[this.version][p] = bytes;
      return Promise.resolve();
    },
    getAsset(p) {
      return Promise.resolve(this.buckets[this.version][p] || null);
    },
    listAssets() {
      return Promise.resolve(Object.keys(this.buckets[this.version]));
    },
    deleteAsset(p) {
      delete this.buckets[this.version][p];
      return Promise.resolve();
    },
    listVersions() {
      return Promise.resolve(Object.keys(this.buckets));
    },
    deleteVersion(v) {
      delete this.buckets[v];
      return Promise.resolve(true);
    },
  };
}

function makePlan(dataVersion, path, bytes, sha256) {
  const item = { path, file: path, sha256, size: bytes.length, group: 'data' };
  return {
    namespace: 'sg',
    dataVersion,
    release: { dataVersion },
    manifest: { dataVersion },
    base: '.',
    bases: ['.'],
    items: [item],
    toDownload: [item],
    needUpdate: true,
  };
}

test('原生 Shell 插件存在时走 NativeShellAdapter（不下载/不解压 ZIP）', async () => {
  const calls = [];
  const prevWindow = global.window;
  global.window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        Shell: {
          async stageShell(args) {
            calls.push(['stage', args]);
            return { dir: '/data/shell/v2', files: 3, skipped: false };
          },
          async activateShell(args) {
            calls.push(['activate', args]);
            return { dir: '/data/shell/v2' };
          },
          async markBootOk() {
            calls.push(['ok']);
            return { ok: true };
          },
          async getShellState() {
            calls.push(['state']);
            return { currentPath: '', currentVersion: '' };
          },
          async cleanupShells() {
            return { removed: [] };
          },
        },
      },
    },
  };
  try {
    const su = new ShellUpdate({ namespace: 'sg', baseUrls: ['https://example.test'], networkAllowed: () => true });
    assert.ok(su.adapter instanceof ShellUpdate.NativeShellAdapter);
    const plan = {
      needUpdate: true,
      shellVersion: 'v2',
      manifest: { schema: 1, shellVersion: 'v2', files: [] },
      pack: { file: 'shell/packs/sg-v2.zip', size: 10, sha256: 'abc' },
      base: 'https://example.test',
      bases: ['https://example.test'],
    };
    const res = await su.install(plan, {});
    assert.equal(res.installed, true);
    assert.equal(calls[0][0], 'stage');
    assert.equal(calls[0][1].shellVersion, 'v2');
    assert.match(calls[0][1].urls[0], /shell\/packs\/sg-v2\.zip\?v=v2$/);
    const act = await su.activate({ shellVersion: 'v2', reload: false });
    assert.equal(act.shellVersion, 'v2');
    assert.ok(calls.some((c) => c[0] === 'activate' && c[1].shellVersion === 'v2'));
    await su.markBootOk();
    assert.ok(calls.some((c) => c[0] === 'ok'));
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
  }
});

test('ready 按 state.appliedVersion 恢复读取桶', async () => {
  const storage = makeStorage();
  storage.meta.state = { appliedVersion: 'v2' };
  storage.meta.index = { dataVersion: 'v2' };
  storage.buckets.v2 = { 'songs/a.json': textBytes('{"x":1}') };
  const cu = new ContentUpdate({ namespace: 'sg', storage });
  assert.equal(await cu.ready(), 'v2');
  assert.equal(storage.version, 'v2');
  assert.deepEqual(await cu.readJson('songs/a.json'), { x: 1 });
});

test('apply 先写入目标版本桶，成功后提交版本指针', async () => {
  const storage = makeStorage();
  storage.meta.state = { appliedVersion: 'seed' };
  storage.buckets.seed['songs/a.json'] = textBytes('{"x":1}');
  const newBytes = textBytes('{"x":2}');
  const sha = await ContentUpdate.sha256Hex(newBytes);
  global.fetch = async () => new Response(newBytes, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const cu = new ContentUpdate({ namespace: 'sg', storage });
  const plan = makePlan('v3', 'songs/a.json', newBytes, sha);
  const res = await cu.apply(plan, {});
  assert.equal(res.failed, 0);
  assert.equal(storage.version, 'v3');
  assert.ok(storage.buckets.v3['songs/a.json']);
  assert.deepEqual(await cu.readJson('songs/a.json'), { x: 2 });
  assert.equal(storage.meta.state.appliedVersion, 'v3');
  assert.equal(await cu.ready(), 'v3');
});

test('apply 走 manifest.packs 整包通道并写入全部条目', async () => {
  const storage = makeStorage();
  const files = {};
  for (let i = 0; i < 4; i++) files['songs/a' + i + '.json'] = textBytes('{"i":' + i + '}');
  const shaMap = {};
  for (const [p, b] of Object.entries(files)) shaMap[p] = await ContentUpdate.sha256Hex(b);
  const packBytes = textBytes('PK-FAKE');
  const packSha = await ContentUpdate.sha256Hex(packBytes);
  const prevWindow = global.window;
  const prevFetch = global.fetch;
  global.window = {
    JSZip: {
      loadAsync: async () => ({
        file: (p) => (files[p] ? { async: async () => files[p] } : null),
      }),
    },
  };
  const fetchUrls = [];
  global.fetch = async (url) => {
    fetchUrls.push(String(url));
    if (String(url).includes('content/packs/data.zip')) {
      return new Response(packBytes, { status: 200, headers: { 'content-type': 'application/zip' } });
    }
    throw new Error('不应逐文件下载: ' + url);
  };
  try {
    const items = Object.keys(files).map((p) => ({
      path: p, id: p, sha256: shaMap[p], size: files[p].length, group: 'data',
    }));
    const plan = {
      namespace: 'sg',
      dataVersion: 'v9',
      release: { dataVersion: 'v9' },
      manifest: {
        dataVersion: 'v9',
        packs: [{ group: 'data', file: 'packs/data.zip', sha256: packSha, size: packBytes.length, count: 4 }],
      },
      base: '.',
      bases: ['.'],
      items,
      toDownload: items,
      needUpdate: true,
    };
    const cu = new ContentUpdate({ namespace: 'sg', storage, releasePath: 'content/release.json' });
    const res = await cu.apply(plan, {});
    assert.equal(res.failed, 0);
    assert.equal(res.success, 4);
    assert.ok(fetchUrls.length > 0 && fetchUrls.every((u) => u.includes('content/packs/data.zip')));
    assert.ok(storage.buckets.v9['songs/a3.json']);
    assert.equal(storage.meta.state.appliedVersion, 'v9');
  } finally {
    global.fetch = prevFetch;
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
  }
});

test('apply 失败时还原版本指针且不污染旧桶', async () => {
  const storage = makeStorage();
  storage.meta.state = { appliedVersion: 'seed' };
  storage.buckets.seed['songs/a.json'] = textBytes('{"x":1}');
  const newBytes = textBytes('{"x":2}');
  const sha = await ContentUpdate.sha256Hex(newBytes);
  global.fetch = async () => new Response(textBytes('bad'), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const cu = new ContentUpdate({ namespace: 'sg', storage });
  const plan = makePlan('v3', 'songs/a.json', newBytes, sha);
  const res = await cu.apply(plan, {});
  assert.equal(res.failed, 1);
  assert.equal(storage.version, 'seed');
  assert.equal(storage.meta.state.appliedVersion, 'seed');
  assert.deepEqual(await cu.readJson('songs/a.json'), { x: 1 });
});

test('check 不覆盖已应用版本', async () => {
  const storage = makeStorage();
  storage.meta.state = { appliedVersion: 'v2' };
  const manifest = { schema: 2, dataVersion: 'v2', shards: [] };
  const manifestBytes = textBytes(JSON.stringify(manifest));
  const manifestSha = await ContentUpdate.sha256Hex(manifestBytes);
  const release = {
    schema: 1,
    dataVersion: 'v2',
    manifest: {
      file: 'content/manifest.json',
      sha256: manifestSha,
      size: manifestBytes.length,
    },
  };
  const enc = (obj) => new Response(JSON.stringify(obj), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  global.fetch = async (url) => {
    if (String(url).indexOf('release.json') !== -1) return enc(release);
    return new Response(manifestBytes, {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const cu = new ContentUpdate({ namespace: 'sg', storage });
  const plan = await cu.check({});
  assert.equal(plan.needUpdate, false);
  assert.equal(storage.meta.state.appliedVersion, 'v2');
});

test('WebShellAdapter 安装不提前切当前壳，激活时写缓存元数据', async () => {
  const ls = {};
  global.localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null),
    setItem: (k, v) => { ls[k] = String(v); },
    removeItem: (k) => { delete ls[k]; },
  };
  const cacheStore = new Map();
  global.caches = {
    open: async (name) => {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        match: async (key) => bucket.get(key),
        put: async (key, res) => { bucket.set(key, res); },
        keys: async () => Array.from(bucket.keys()).map((u) => ({ url: u })),
      };
    },
  };
  const adapter = new ShellUpdate.WebShellAdapter();
  adapter._writeMeta('v2', { setCurrent: false });
  let meta = JSON.parse(ls['cu-shell-meta']);
  assert.equal(meta.installed, 'v2');
  assert.equal(meta.current, undefined);
  await adapter.activate('v2');
  meta = JSON.parse(ls['cu-shell-meta']);
  assert.equal(meta.current, 'v2');
  const active = cacheStore.get('cu-shell-meta').get('https://shell.local/__active__');
  assert.ok(active);
  const activeMeta = await active.json();
  assert.equal(activeMeta.current, 'v2');
  assert.equal(activeMeta.bucket, 'cu-shell-v2');
});

test('WebShellAdapter.install 支持预解压 _zipEntries（同步字节不再当 Promise）', async () => {
  installFakeLocalStorage();
  const cacheStore = new Map();
  global.caches = {
    open: async (name) => {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        match: async (key) => bucket.get(key),
        put: async (key, res) => { bucket.set(key, res); },
        keys: async () => Array.from(bucket.keys()).map((u) => ({ url: u })),
        delete: async (key) => { bucket.delete(key); },
      };
    },
  };
  const bytes = textBytes('hello shell');
  const sha = await ContentUpdate.sha256Hex(bytes);
  const adapter = new ShellUpdate.WebShellAdapter();
  const res = await adapter.install({
    shellVersion: 'v9',
    files: [{ path: 'index.html', size: bytes.length, sha256: sha }],
    _zipEntries: { 'index.html': bytes },
  }, {});
  assert.equal(res.done, 1);
  assert.equal(res.failed, 0);
  const stored = cacheStore.get('cu-shell-v9').get('https://shell.local/index.html');
  assert.ok(stored);
});

function installFakeLocalStorage() {
  const ls = {};
  global.localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null),
    setItem: (k, v) => { ls[k] = String(v); },
    removeItem: (k) => { delete ls[k]; },
  };
  return ls;
}

test('壳门控在能力满足时返回 ok', () => {
  installFakeLocalStorage();
  const su = new ShellUpdate({ namespace: 'sg', adapter: { install: async () => ({}) } });
  assert.deepEqual(su._validateGate({}), { ok: true });
  // 缺少能力时返回具体原因
  const denied = su._validateGate({ requiredCapabilities: ['native-shell'] });
  assert.equal(denied.ok, false);
});

test('install 可在无 JSZip 环境按清单安装（ensureJSZip 作用域可达）', async () => {
  const ls = installFakeLocalStorage();
  const adapter = {
    install: async () => ({ done: 1, failed: 0, dir: 'shell/v2' }),
    getCurrentDir: () => null,
  };
  const su = new ShellUpdate({ namespace: 'sg', adapter });
  const res = await su.install({
    needUpdate: true,
    shellVersion: 'v2',
    files: [{ path: 'index.html' }],
  }, {});
  assert.equal(res.installed, true);
  assert.equal(res.dir, 'shell/v2');
  assert.equal(JSON.parse(ls['cu_shell_pending']).shellVersion, 'v2');
});

test('install 拒绝越界路径', async () => {
  installFakeLocalStorage();
  const adapter = { install: async () => ({ done: 0, failed: 0 }), getCurrentDir: () => null };
  const su = new ShellUpdate({ namespace: 'sg', adapter });
  await assert.rejects(su.install({
    needUpdate: true,
    shellVersion: 'v2',
    files: [{ path: '../evil.js' }],
  }, {}), /非法路径/);
});

test('rollback 透传 persist/noReload，不强制持久化壳路径', async () => {
  const ls = installFakeLocalStorage();
  ls['cu_shell_previous'] = JSON.stringify({ shellVersion: 'v1', dir: 'shell/v1' });
  ls['cu_shell_pending'] = JSON.stringify({ shellVersion: 'v2', attempts: 2 });
  const activations = [];
  const adapter = {
    activate: async (version, opts) => { activations.push({ version, opts }); return {}; },
    activateSeed: async () => ({}),
    getCurrentDir: () => null,
  };
  const su = new ShellUpdate({ namespace: 'sg', adapter });
  await su.rollback({ noReload: true, persist: false });
  assert.equal(activations.length, 1);
  assert.equal(activations[0].version, 'v1');
  assert.equal(activations[0].opts.reload, false);
  assert.equal(activations[0].opts.persist, false);
  assert.equal(ls['cu_shell_pending'], undefined);
});

test('AndroidShellAdapter.activate 在 persist:false 时不调用 persistServerBasePath', async () => {
  installFakeLocalStorage();
  const calls = [];
  const cap = {
    Plugins: {
      Filesystem: {
        getUri: async () => ({ uri: 'file:///data/shell/v2' }),
      },
      WebView: {
        setServerBasePath: async (arg) => { calls.push(['base', arg.path]); },
        persistServerBasePath: async () => { calls.push(['persist']); },
        reload: async () => { calls.push(['reload']); },
      },
    },
    Config: { getPlatform: () => 'android' },
  };
  const adapter = new ShellUpdate.AndroidShellAdapter(cap);
  await adapter.activate('v2', { reload: false, persist: false });
  assert.ok(calls.some((c) => c[0] === 'base'));
  assert.ok(!calls.some((c) => c[0] === 'persist'));
  calls.length = 0;
  await adapter.activate('v2', { reload: false });
  assert.ok(calls.some((c) => c[0] === 'persist'));
});

test('内容引擎 cleanup 只删除旧版本桶，保留当前版本与种子', async () => {
  const storage = makeStorage();
  storage.meta.state = { appliedVersion: 'v2' };
  storage.buckets.v2 = { 'songs/a.json': textBytes('{"x":2}') };
  storage.buckets.v1 = { 'songs/a.json': textBytes('{"x":1}') };
  storage.buckets.orphan = {};
  const cu = new ContentUpdate({ namespace: 'sg', storage });
  await cu.ready();
  const removed = await cu.cleanup();
  removed.sort();
  assert.deepEqual(removed, ['orphan', 'v1']);
  assert.ok(storage.buckets.v2);
  assert.ok(storage.buckets.seed);
});

test('WebShellAdapter.cleanup 删除旧壳桶并保留 meta 桶', async () => {
  installFakeLocalStorage();
  const cacheStore = new Map([
    ['cu-shell-meta', {}],
    ['cu-shell-v1', {}],
    ['cu-shell-v2', {}],
    ['cu-shell-v3', {}],
    ['cu-data-sg-v2', {}],
  ]);
  global.caches = {
    keys: async () => Array.from(cacheStore.keys()),
    delete: async (name) => cacheStore.delete(name),
    open: async () => ({}),
  };
  const adapter = new ShellUpdate.WebShellAdapter();
  const removed = await adapter.cleanup(['v1', 'v2']);
  assert.deepEqual(removed, ['v3']);
  assert.ok(cacheStore.has('cu-shell-meta'));
  assert.ok(cacheStore.has('cu-shell-v1'));
  assert.ok(cacheStore.has('cu-shell-v2'));
  assert.ok(cacheStore.has('cu-data-sg-v2'));
  assert.ok(!cacheStore.has('cu-shell-v3'));
});

test('ShellUpdate.cleanup 保留当前、上一版本与 pending 版本', async () => {
  const ls = installFakeLocalStorage();
  ls['cu_shell_current'] = JSON.stringify({ shellVersion: 'v2' });
  ls['cu_shell_previous'] = JSON.stringify({ shellVersion: 'v1' });
  ls['cu_shell_pending'] = JSON.stringify({ shellVersion: 'v4' });
  let kept = null;
  const adapter = {
    cleanup: async (keep) => { kept = keep.slice().sort(); return []; },
  };
  const su = new ShellUpdate({ namespace: 'sg', adapter });
  await su.cleanup();
  assert.deepEqual(kept, ['v1', 'v2', 'v4']);
});

test('markBootOk 只清除当前运行壳对应的 pending', async () => {
  const ls = installFakeLocalStorage();
  ls['cu_shell_current'] = JSON.stringify({ shellVersion: 'v1' });
  ls['cu_shell_pending'] = JSON.stringify({ shellVersion: 'v2', attempts: 1 });
  const adapter = { cleanup: async () => [] };
  const su = new ShellUpdate({ namespace: 'sg', adapter });
  await su.markBootOk();
  assert.equal(JSON.parse(ls['cu_shell_pending']).shellVersion, 'v2');
  ls['cu_shell_current'] = JSON.stringify({ shellVersion: 'v2' });
  await su.markBootOk();
  assert.equal(ls['cu_shell_pending'], undefined);
});

test('check 的分片清单路径按内容目录（content/）解析', async () => {
  const storage = makeStorage();
  const shard = {
    schema: 1,
    items: [{ id: 'songs/a.json', file: 'songs/a.json', sha256: 'x', size: 2 }],
  };
  const shardBytes = textBytes(JSON.stringify(shard));
  const shardSha = await ContentUpdate.sha256Hex(shardBytes);
  const manifest = {
    schema: 2,
    dataVersion: 'v2',
    shards: [{ group: 'songs', file: 'manifests/songs.json', sha256: shardSha, size: shardBytes.length }],
  };
  const manifestBytes = textBytes(JSON.stringify(manifest));
  const manifestSha = await ContentUpdate.sha256Hex(manifestBytes);
  const release = {
    schema: 1,
    dataVersion: 'v2',
    manifest: { file: 'content/manifest.json', sha256: manifestSha, size: manifestBytes.length },
  };
  const urls = [];
  const enc = (obj) => new Response(JSON.stringify(obj), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  global.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.indexOf('release.json') !== -1) return enc(release);
    if (u.indexOf('content/manifest.json') !== -1) {
      return new Response(manifestBytes, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.indexOf('content/manifests/songs.json') !== -1) {
      return new Response(shardBytes, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  const cu = new ContentUpdate({ namespace: 'sg', storage, baseUrls: ['https://example.test'] });
  const plan = await cu.check({});
  assert.equal(plan.needUpdate, true);
  assert.ok(urls.some((u) => u.indexOf('https://example.test/content/manifests/songs.json') === 0));
  assert.ok(!urls.some((u) => u.indexOf('https://example.test/manifests/songs.json') === 0));
});

test('内容 check releaseOnly 只请求 release.json，不拉 manifest/分片', async () => {
  const storage = makeStorage();
  const release = {
    schema: 1,
    dataVersion: 'v2',
    manifest: { file: 'content/manifest.json', sha256: 'm', size: 1 },
  };
  const urls = [];
  global.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.indexOf('release.json') !== -1) {
      return new Response(JSON.stringify(release), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  const cu = new ContentUpdate({ namespace: 'sg', storage, baseUrls: ['https://example.test'] });
  const plan = await cu.check({ releaseOnly: true });
  assert.equal(plan.releaseOnly, true);
  assert.equal(plan.needUpdate, true);
  assert.equal(plan.dataVersion, 'v2');
  assert.equal(urls.length, 1);
  assert.ok(urls[0].indexOf('https://example.test/content/release.json') === 0);
  assert.equal(storage.meta.state.checkedVersion, 'v2');
});

test('自动检查受 throttle 限制，未过期时不重复发请求', async () => {
  const storage = makeStorage();
  const release = {
    schema: 1,
    dataVersion: 'v2',
    manifest: { file: 'content/manifest.json', sha256: 'm', size: 1 },
  };
  let count = 0;
  global.fetch = async () => {
    count += 1;
    return new Response(JSON.stringify(release), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const cu = new ContentUpdate({ namespace: 'sg', storage, baseUrls: ['https://example.test'] });
  const first = await cu.check({ auto: true, releaseOnly: true });
  assert.equal(first.needUpdate, true);
  const second = await cu.check({ auto: true, releaseOnly: true });
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'throttled');
  assert.equal(count, 1);
});

test('壳 check releaseOnly 只请求壳 release.json，不拉壳 manifest', async () => {
  const ls = installFakeLocalStorage();
  ls['cu_shell_current'] = JSON.stringify({ shellVersion: 'v1', baseVersion: '1.0.0' });
  const prevWindow = global.window;
  delete global.window;
  try {
    const release = {
      schema: 1,
      shellVersion: 'v2',
      manifest: { file: 'shell/manifest.json', sha256: 'm' },
      platforms: [],
    };
    const urls = [];
    global.fetch = async (url) => {
      const u = String(url);
      urls.push(u);
      if (u.indexOf('shell/release.json') !== -1) {
        return new Response(JSON.stringify(release), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    };
    const su = new ShellUpdate({ namespace: 'sg', adapter: { install: async () => ({}) }, baseUrls: ['https://example.test'] });
    const plan = await su.check({ releaseOnly: true });
    assert.equal(plan.releaseOnly, true);
    assert.equal(plan.needUpdate, true);
    assert.equal(plan.shellVersion, 'v2');
    assert.equal(plan.manifest, null);
    assert.equal(urls.length, 1);
    assert.ok(urls[0].indexOf('https://example.test/shell/release.json') === 0);
  } finally {
    if (prevWindow === undefined) delete global.window; else global.window = prevWindow;
  }
});

test('壳 minBaseVersion 高于当前基础包时返回基线包更新标记', async () => {
  const ls = installFakeLocalStorage();
  ls['cu_shell_current'] = JSON.stringify({ shellVersion: 'v1', baseVersion: '1.0.0' });
  const prevWindow = global.window;
  delete global.window;
  try {
    const release = {
      schema: 1,
      shellVersion: 'v2',
      minBaseVersion: '2.0.0',
      manifest: { file: 'shell/manifest.json', sha256: 'm' },
      platforms: [],
    };
    global.fetch = async () => new Response(JSON.stringify(release), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    const su = new ShellUpdate({ namespace: 'sg', adapter: { install: async () => ({}) }, baseUrls: ['https://example.test'] });
    const plan = await su.check({ releaseOnly: true });
    assert.equal(plan.skipped, true);
    assert.equal(plan.baseOk, false);
    assert.equal(plan.needUpdate, false);
    assert.equal(plan.reason, 'BASE_UPDATE_REQUIRED');
  } finally {
    if (prevWindow === undefined) delete global.window; else global.window = prevWindow;
  }
});
