'use strict';
/**
 * Service Worker v5「安装包模型」回归测试（node:test + vm 沙箱）
 *
 * 约定（src/templates/main_sw.js）：
 *  - SW install 不再预缓存全量应用资源；应用资源只由页面进度条写入
 *    bk-data-{version}，并写完成标记 ./__bk_bundle__。
 *  - SW 只把「带完成标记」的包当作应用资源来源；安装中途的包没有标记，
 *    因此切换是原子的，不会出现「新外壳 + 旧脚本」。
 *  - 一次性迁移：存在活跃 worker 且没有任何带标记的包时，SW 把整份清单
 *    （APP_CORE_URLS + vendor）写进 bk-data-{APP_VERSION} 并打标记、
 *    删掉其它包、skipWaiting，然后在 activate 删掉旧的 bk-main。
 *  - 迁移不完整（有资源失败）时：不写标记、不 skipWaiting、不切换。
 *
 * 动因：SW 与页面进度条各自下载一遍全部资源（旧模型每次部署约 12MB 重复流量）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');

const TEMPLATE = readFileSync(
  join(__dirname, '..', '..', 'src', 'templates', 'main_sw.js'),
  'utf8'
);

const ORIGIN = 'https://example.com';
const abs = (u) => new URL(u, ORIGIN + '/').href;

function makeResponse(body, ct) {
  const contentType = ct || 'application/json';
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const res = {
    status: 200,
    headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? contentType : null) },
    text: () => Promise.resolve(text),
  };
  res.clone = () => makeResponse(body, contentType);
  return res;
}

/** 内存 CacheStorage：键按绝对 URL 归一化（模拟浏览器解析 ./ 相对路径） */
function makeCaches() {
  const buckets = new Map();
  function open(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    const m = buckets.get(name);
    return Promise.resolve({
      match: (u) => {
        const r = m.get(abs(u));
        return Promise.resolve(r ? (typeof r.clone === 'function' ? r.clone() : r) : undefined);
      },
      put: (u, r) => { m.set(abs(u), r); return Promise.resolve(); },
      keys: () => Promise.resolve(Array.from(m.keys())),
    });
  }
  return {
    open,
    keys: () => Promise.resolve(Array.from(buckets.keys())),
    delete: (n) => Promise.resolve(buckets.delete(n)),
    has: (n) => Promise.resolve(buckets.has(n)),
    match: async (u) => {
      for (const m of buckets.values()) if (m.has(abs(u))) return m.get(abs(u)).clone();
      return undefined;
    },
    _buckets: buckets,
  };
}

function createSw(opts) {
  opts = opts || {};
  const caches = makeCaches();
  const fetchCalls = [];
  const fetchCounts = {};
  const listeners = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    caches,
    fetch: async (arg) => {
      const url = typeof arg === 'string' ? arg : (arg && arg.url);
      fetchCalls.push(url);
      const count = (fetchCounts[url] || 0) + 1;
      fetchCounts[url] = count;
      if (opts.failUrl && String(url).indexOf(opts.failUrl) !== -1) {
        return { status: 500, headers: { get: () => 'text/plain' } };
      }
      if (opts.failOnceUrl && String(url).indexOf(opts.failOnceUrl) !== -1
          && count <= (opts.failOnceCount || 1)) {
        return { status: 500, headers: { get: () => 'text/plain' } };
      }
      return makeResponse({ ok: 1, url: url });
    },
    Request: function Request(url, init) { this.url = abs(url); this.init = init; },
    Response: function Response(body, init) {
      this.body = body;
      this.init = init;
      this.status = 200;
      this.text = () => Promise.resolve(String(body));
      this.headers = { get: (n) => (String(n).toLowerCase() === 'content-type'
        ? ((init && init.headers && init.headers['Content-Type']) || null) : null) };
      this.clone = () => this;
    },
    AbortController: function AbortController() { this.abort = () => {}; this.signal = {}; },
    URL,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Set,
    Map,
    Date,
    Math,
  };
  sandbox.self = sandbox;
  sandbox.self.location = { origin: ORIGIN };
  sandbox.self.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  sandbox.self.registration = { active: opts.hasActiveWorker ? { state: 'activated' } : null };
  sandbox.self.clients = { claim: async () => {}, matchAll: async () => [] };
  sandbox.self.skipWaiting = () => { sandbox._skipWaiting = true; };
  sandbox.navigator = {};

  const code = TEMPLATE
    .replace(/\{\{APP_VERSION\}\}/g, '1.2.3')
    .replace(/\{\{BUILD_ID\}\}/g, 'build-1')
    .replace('/* __APP_CORE_URLS__ */', "'./index.html', './js/a.js'")
    .replace('/* __VENDOR_PRECACHE_URLS__ */', "'./vendor/fonts/x.woff2'");

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  async function fireInstall() {
    const pending = [];
    for (const fn of listeners.install || []) fn({ waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
  }
  async function fireActivate() {
    const pending = [];
    for (const fn of listeners.activate || []) fn({ waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
  }
  return { sandbox, caches, fetchCalls, fetchCounts, opts, fireInstall, fireActivate, listeners };
}

const ALL_URLS = ['./', './js/a.js', './vendor/fonts/x.woff2'];

describe('SW install：不再全量预缓存', () => {
  test('首次安装（无活跃 worker）不预缓存、不抢激活，交给进度条安装', async () => {
    const env = createSw({ hasActiveWorker: false });
    await env.fireInstall();
    assert.equal(env.fetchCalls.length, 0, '全新安装不应由 SW 下载资源');
    assert.equal(env.sandbox._skipWaiting, undefined, '不应 skipWaiting');
    const keys = await env.caches.keys();
    assert.deepEqual(keys, [], '不应创建任何缓存');
  });

  test('已是新模型（有带标记的安装包）→ 更新时不下载任何资源', async () => {
    const env = createSw({ hasActiveWorker: true });
    const bundle = await env.caches.open('bk-data-1.0.0');
    await bundle.put('./__bk_bundle__', makeResponse('1.0.0'));

    await env.fireInstall();
    assert.equal(env.fetchCalls.length, 0, '已有完整安装包时不应重复下载');
    assert.equal(env.sandbox._skipWaiting, undefined, '常规更新应等页面显式激活');
  });
});

describe('SW install：老用户一次性迁移', () => {
  test('无完成标记 + 有活跃 worker → 全量写入隔离的 bk-bundle-{APP_VERSION} 并打标记', async () => {
    const env = createSw({ hasActiveWorker: true });
    // 旧模型遗留：bk-main 里是整份旧应用，另有一个无标记的旧包
    const main = await env.caches.open('bk-main');
    await main.put('./js/a.js', makeResponse({ old: 1 }));
    const oldBundle = await env.caches.open('bk-data-0.9.0');
    await oldBundle.put('./js/a.js', makeResponse({ old: 0 }));

    await env.fireInstall();

    assert.equal(env.fetchCalls.length, ALL_URLS.length, '迁移应下载整份清单（含 vendor）');
    assert.deepEqual(env.fetchCalls, ALL_URLS.map(abs), '首页应直接下载根入口，不请求会重定向的 index.html');
    const keys = await env.caches.keys();
    // 旧模型页面同时也会写 bk-data-{新版}（无标记），迁移必须写独立前缀避免互相删除
    assert.deepEqual(keys.sort(), ['bk-bundle-1.2.3'], '迁移后只保留新包（旧 bk-data 包已清理）');

    const bundle = await env.caches.open('bk-bundle-1.2.3');
    const entries = (await bundle.keys())
      .map((u) => new URL(u).pathname)
      .filter((p) => p !== '/__bk_build__')
      .sort();
    assert.deepEqual(entries.sort(), ['/index.html', '/js/a.js', '/vendor/fonts/x.woff2', '/__bk_bundle__'].sort(),
      '整份清单 + 完成标记都要在包里');
    assert.ok(await bundle.match('./__bk_bundle__'), '必须有完成标记');
    assert.ok(await bundle.match('./__bk_build__'), '必须记录构建进度戳（供同构建续传）');
    assert.equal(env.sandbox._skipWaiting, true, '迁移成功要立刻接管');
  });

  test('迁移有资源失败 → 重试 3 轮后 install 失败、不写标记、保留迁移进度与旧缓存', async () => {
    const env = createSw({ hasActiveWorker: true, failUrl: '/js/a.js' });
    // 旧包没有完成标记（老模型）
    const oldBundle = await env.caches.open('bk-data-0.9.0');
    await oldBundle.put('./js/a.js', makeResponse({ old: 0 }));

    // install 必须失败：否则新 SW 会一直 waiting，老页面永远不会再重试迁移
    await assert.rejects(() => env.fireInstall(), /migration incomplete/);

    assert.equal(env.sandbox._skipWaiting, undefined, '不完整时不得接管');
    const keys = await env.caches.keys();
    assert.deepEqual(keys.sort(), ['bk-bundle-1.2.3', 'bk-data-0.9.0'],
      '旧包必须保留；迁移中的 bk-bundle 保留部分进度供下次续传（无完成标记不会被命中）');
    assert.equal(env.fetchCalls.filter((u) => String(u).indexOf('/js/a.js') !== -1).length, 3,
      '失败资源应在同一次 install 内重试 3 轮');
    const old = await env.caches.open('bk-data-0.9.0');
    assert.equal(await old.match('./__bk_bundle__'), undefined, '旧包不会凭空获得完成标记');
    const partial = await env.caches.open('bk-bundle-1.2.3');
    assert.equal(await partial.match('./__bk_bundle__'), undefined, '失败时不得写完成标记');
    assert.ok(await partial.match('./__bk_build__'), '必须保留进度戳');
    assert.ok(await partial.match('./index.html'), '已成功下载的条目应保留');
    assert.equal(await partial.match('./js/a.js'), undefined);
  });

  test('偶发失败 → 同一次 install 内重试成功（不整包重下）', async () => {
    const env = createSw({ hasActiveWorker: true, failOnceUrl: '/js/a.js', failOnceCount: 1 });

    await env.fireInstall();

    assert.equal(env.sandbox._skipWaiting, true, '重试成功后应接管');
    const bundle = await env.caches.open('bk-bundle-1.2.3');
    assert.ok(await bundle.match('./__bk_bundle__'), '必须有完成标记');
    assert.equal(env.fetchCalls.filter((u) => String(u).indexOf('/js/a.js') !== -1).length, 2,
      '失败资源只需重试一次');
    assert.equal(env.fetchCalls.filter((u) => u === abs('./')).length, 1,
      '已成功资源不应重下');
  });

  test('同一构建再次 install → 跳过已下载条目续传，只补失败资源', async () => {
    const env = createSw({ hasActiveWorker: true, failUrl: '/js/a.js' });
    await assert.rejects(() => env.fireInstall(), /migration incomplete/);

    env.fetchCalls.length = 0;
    env.opts.failUrl = ''; // 网络恢复
    await env.fireInstall();

    assert.equal(env.sandbox._skipWaiting, true, '续传补齐后应接管');
    assert.deepEqual(env.fetchCalls.map((u) => new URL(u).pathname), ['/js/a.js'],
      '只应补下上次失败的资源');
    const keys = await env.caches.keys();
    assert.deepEqual(keys, ['bk-bundle-1.2.3'], '成功后清理所有其它安装包');
    const bundle = await env.caches.open('bk-bundle-1.2.3');
    assert.ok(await bundle.match('./__bk_bundle__'));
    assert.ok(await bundle.match('./index.html'), '上次成功的条目必须仍在');
    assert.ok(await bundle.match('./vendor/fonts/x.woff2'));
  });

  test('迁移成功后立即删掉旧 bk-main（旧应用整份留在里面，纯占空间）', async () => {
    const env = createSw({ hasActiveWorker: true });
    const main = await env.caches.open('bk-main');
    await main.put('./index.html', makeResponse('<html>old</html>', 'text/html'));

    await env.fireInstall();

    const keys = await env.caches.keys();
    assert.equal(keys.indexOf('bk-main'), -1, '迁移完成即应删除旧运行时缓存');
    assert.deepEqual(keys, ['bk-bundle-1.2.3']);
  });

  test('常规更新（已有安装包）不删 bk-main（避免误伤离线图片/PDF 缓存）', async () => {
    const env = createSw({ hasActiveWorker: true });
    const bundle = await env.caches.open('bk-data-1.0.0');
    await bundle.put('./__bk_bundle__', makeResponse('1.0.0'));
    const main = await env.caches.open('bk-main');
    await main.put('./images/x.png', makeResponse('png', 'image/png'));

    await env.fireInstall();
    await env.fireActivate();

    const keys = await env.caches.keys();
    assert.ok(keys.indexOf('bk-main') !== -1, '未发生迁移时不应删除运行时缓存');
  });
});
