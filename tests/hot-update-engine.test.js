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
