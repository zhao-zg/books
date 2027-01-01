'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const worker = fs.readFileSync(path.join(__dirname, '../src/templates/main_sw.js'), 'utf8').replaceAll('{{APP_VERSION}}', '1.0.0');
const app = 'books';
const main = 'bk-main';
const root = 'https://example.test/';
const active = `hot-${app}-2.0.0`;
const metaKey = 'https://hot.local/meta';

function boot() {
  const buckets = new Map();
  const listeners = {};
  const key = req => new URL(req.url || req, root).href;
  const caches = {
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const bucket = buckets.get(name);
      return {
        async keys() { return Array.from(bucket.keys(), url => ({ url })); },
        async match(req) { return bucket.get(key(req))?.clone(); },
        async put(req, response) { bucket.set(key(req), response); }
      };
    },
    async match(req, { cacheName } = {}) {
      for (const name of cacheName ? [cacheName] : buckets.keys()) {
        const hit = buckets.get(name)?.get(key(req));
        if (hit) return hit.clone();
      }
    },
    async keys() { return [...buckets.keys()]; },
    async has(name) { return buckets.has(name); },
    async delete(name) { return buckets.delete(name); }
  };
  vm.runInNewContext(worker, {
    self: { registration: { scope: root }, location: new URL('sw.js', root), clients: { async claim() {} },
      addEventListener(name, fn) { listeners[name] = fn; } },
    caches, URL, Request, Response, AbortController, console,
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    async fetch() { throw Error('offline'); }
  });
  async function put(name, url, body) {
    await (await caches.open(name)).put(url, new Response(body, { headers: { 'Content-Type': url.endsWith('/') || url.endsWith('.html') ? 'text/html' : 'text/plain' } }));
  }
  return {
    put, buckets,
    meta: fields => put('hot-meta', metaKey, JSON.stringify({ app, activeVersion: '2.0.0', ...fields })),
    notify: data => listeners.message({ data }),
    activate: () => new Promise(resolve => listeners.activate({ waitUntil: resolve })),
    async get(url, mode = 'navigate', cache = 'default') {
      let response;
      listeners.fetch({ request: { url: key(url), mode, cache, method: 'GET' }, respondWith(p) { response = p; } });
      return response && (await response).text();
    }
  };
}

test('热更入口只有 index.html 时，根路径、刷新、带参数入口及离线导航均优先命中', async () => {
  const sw = boot();
  await sw.put(`hot-${app}-1.0.0`, '/', 'old');
  await sw.put(main, '/', 'legacy');
  await sw.put(active, '/index.html', 'current');
  await sw.meta();
  await sw.activate();
  assert.ok(sw.buckets.has('hot-meta') && sw.buckets.has(active));
  for (const url of ['/', '/index.html', '/?pwa=1', '/index.html?t=2', '/deep/link']) {
    assert.equal(await sw.get(url, 'navigate', 'no-cache'), 'current', url);
  }
});

test('同版本切换只读活动桶，兼容两种通知，未通知的导航也读取最新指针', async () => {
  const sw = boot();
  for (const name of [active, active + '-alt']) {
    await sw.put(name, '/index.html', name);
    await sw.put(name, '/js/app.js', name);
  }
  await sw.meta();
  assert.equal(await sw.get('/js/app.js', 'cors'), active);
  await sw.meta({ activeCache: active + '-alt' });
  sw.notify({ type: 'HOT_META_CHANGED' });
  assert.equal(await sw.get('/js/app.js?v=2', 'cors'), active + '-alt');
  await sw.meta({ activeCache: active });
  sw.notify('HOT_META_CHANGED');
  assert.equal(await sw.get('/js/app.js', 'cors'), active);
  await sw.meta({ activeCache: active + '-alt' });
  assert.equal(await sw.get('/'), active + '-alt');
});

test('无活动版本、活动桶缺失、外部或非法指针不得命中待确认、旧版或暂存热更', async () => {
  const sw = boot();
  for (const name of [active, active + '-alt', `hot-${app}-1.0.0`, 'hot-other-2.0.0', active + '-stage']) {
    await sw.put(name, '/', 'wrong');
    await sw.put(name, '/js/app.js', 'wrong');
  }
  await sw.put(main, '/', 'legacy');
  await sw.put(main, '/js/app.js', 'legacy');
  for (const fields of [null, { activeVersion: '' }, { activeVersion: '3.0.0' }, { app: 'other' }, { activeCache: active + '-stage' }]) {
    if (fields) await sw.meta(fields);
    assert.equal(await sw.get('/'), 'legacy');
    assert.equal(await sw.get('/deep/link'), 'legacy');
    assert.equal(await sw.get('/js/app.js', 'cors'), 'legacy');
  }
});

test('非导航更新请求不由 SW 响应', async () => {
  const sw = boot();
  await sw.put(active, '/index.html', 'current');
  await sw.meta();
  assert.equal(await sw.get('/index.html?v=123456789abc&__hot=1', 'cors', 'reload'), undefined);
  assert.equal(await sw.get('/index.html', 'cors', 'reload'), 'current');
  assert.equal(await sw.get('/?__hot=1', 'navigate', 'reload'), 'current');
  for (const cache of ['no-cache', 'no-store']) {
    for (const url of ['/hot/release.json', '/version.json', '/js/app.js']) {
      assert.equal(await sw.get(url, 'cors', cache), undefined);
    }
  }
});
