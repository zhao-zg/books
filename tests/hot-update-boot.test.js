'use strict';

const test = require('node:test');
const assert = require('node:assert');

function makeCache() {
  const entries = new Map();
  return {
    entries,
    async match(key) { return entries.get(key) || undefined; },
    async put(key, res) { entries.set(key, res); },
    async delete(key) { return entries.delete(key); },
    async keys() { return Array.from(entries.keys()); },
  };
}

function loadBoot(meta) {
  const ls = {};
  global.localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null),
    setItem: (k, v) => { ls[k] = String(v); },
    removeItem: (k) => { delete ls[k]; },
  };
  const cacheStore = new Map();
  global.caches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, makeCache());
      return cacheStore.get(name);
    },
    async has(name) { return cacheStore.has(name); },
    async delete(name) { return cacheStore.delete(name); },
  };
  const fetched = [];
  global.fetch = async (url) => {
    const href = typeof url === 'string' ? url : (url && url.url) || String(url);
    fetched.push(href);
    if (/boot-meta\.json/.test(href)) {
      return new Response(JSON.stringify(meta), { status: 200 });
    }
    throw new Error('unexpected fetch: ' + href);
  };
  global.window = {};
  const modPath = require.resolve('../src/boot/shell-updater.js');
  delete require.cache[modPath];
  const SU = require(modPath);
  return { SU, cacheStore, fetched, ls };
}

test('已有热更内容时冷启动跳过种子解压，不用旧种子覆盖新内容', async () => {
  const meta = {
    namespace: 'sg', baseVersion: '1.0.0', seedDataVersion: 'seed111',
    seedContent: { file: 'seed-content.zip', sha256: '', size: 0 },
  };
  const { SU, cacheStore, fetched } = loadBoot(meta);
  const metaCache = await caches.open('cu-meta-sg');
  await metaCache.put('https://cu.local/__meta__/state', new Response(JSON.stringify({
    appliedVersion: 'newer222',
  }), { headers: { 'Content-Type': 'application/json' } }));
  await caches.open('cu-data-sg-newer222');
  const res = await SU.installContentSeed({ force: false });
  assert.equal(res.skipped, true);
  assert.equal(res.dataVersion, 'newer222');
  assert.ok(!fetched.some((u) => /seed-content\.zip/.test(u)));
});

test('内容状态指向的桶已不存在时不跳过种子安装', async () => {
  const meta = {
    namespace: 'sg', baseVersion: '1.0.0', seedDataVersion: 'seed111',
    seedContent: { file: 'seed-content.zip', sha256: '', size: 0 },
  };
  const { SU, fetched } = loadBoot(meta);
  const metaCache = await caches.open('cu-meta-sg');
  await metaCache.put('https://cu.local/__meta__/state', new Response(JSON.stringify({
    appliedVersion: 'evicted333',
  }), { headers: { 'Content-Type': 'application/json' } }));
  await assert.rejects(SU.installContentSeed({ force: false }), /unexpected fetch/);
  assert.ok(fetched.some((u) => /seed-content\.zip/.test(u)));
});
