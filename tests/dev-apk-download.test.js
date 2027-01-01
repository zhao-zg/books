'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto, createHash } = require('node:crypto');
const { JSDOM } = require('jsdom');

const read = file => readFileSync(join(__dirname, '../src/static/js', file), 'utf8');
const code = ['au-utils', 'au-ui', 'au-core'].map(name => read('app-update/' + name + '.js')).join('\n') + '\nwindow.AppUpdate = AppUpdate;';
const url = 'https://example.test/dev.apk';
const payload = Buffer.from('dev-apk');
const meta = { size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function fixture(t, overrides = {}) {
  const dom = new JSDOM('<body></body>');
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const calls = [];
  function openDialog({ id, html, onClose }) {
    const mask = document.createElement('div');
    mask.id = id;
    mask.innerHTML = html;
    document.body.appendChild(mask);
    function close() { calls.push('close'); mask.remove(); onClose(); }
    host.back = close;
    return { mask, close };
  }
  const host = { openDialog };
  const win = { CX: host, BK: host, crypto: webcrypto, navigator: {}, Capacitor: { isNativePlatform: () => false, Plugins: {
    Filesystem: {
      mkdir: async () => {}, deleteFile: async () => {},
      writeFile: async () => { calls.push('write'); }, getUri: async () => ({ uri: 'file:///dev.apk' }),
      ...overrides.fs
    },
    ApkInstaller: { install: async () => { calls.push('install'); if (overrides.install) await overrides.install(); } }
  } } };
  const fetch = overrides.fetch || (async () => new Response(payload));
  new Function('window', 'document', 'fetch', 'alert', 'console', code)(win, document, fetch,
    () => calls.push('alert'), { warn() {}, error() {}, log() {} });
  const run = () => win.AppUpdate.downloadDevApk({ ...meta, ...overrides.meta }, { url, mirrors: ['https://mirror.test/'] });
  return { run, calls, back: () => host.back(), cancel: () => document.querySelector('button').click() };
}

test('开发版安装包文件名或校验信息无效时不下载', async t => {
  for (const meta of [{ file: '../bad.apk' }, { file: 'a\\b.apk' }, { size: 0 }, { sha256: '' }]) {
    let requests = 0;
    const env = fixture(t, { meta, fetch: async () => { requests++; return new Response(payload); } });
    assert.equal((await env.run()).status, 'error');
    assert.equal(requests, 0);
    assert.deepEqual(env.calls, ['alert']);
  }
});

test('原生版本读取失败时仍优先显示实际热更版本', async () => {
  const win = { Capacitor: { Plugins: { App: { async getInfo() { throw Error('unavailable'); } } } },
    CXHotUpdate: { getState: async () => ({ activeVersion: '1.2.3' }) } };
  const getVersion = new Function('window', 'localStorage', read('app-update/au-ui.js') + '\nreturn getCurrentApkVersion;')(win, { getItem: () => '1.2.0' });
  assert.equal(await getVersion(), '1.2.3');
});

test('取消按钮中断下载，不尝试下一线路，不弹失败提示', async t => {
  const started = deferred();
  let requests = 0;
  const env = fixture(t, { fetch: (_, { signal }) => {
    requests++;
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  } });
  const task = env.run();
  const signal = await started.promise;
  env.cancel();
  assert.equal((await task).status, 'cancelled');
  assert.equal(signal.aborted, true);
  assert.equal(requests, 1);
  assert.deepEqual(env.calls, ['close']);
});

test('系统返回在建目录时取消，异步返回后不再开始写文件', async t => {
  const started = deferred(), pending = deferred();
  const env = fixture(t, { fs: { mkdir() { started.resolve(); return pending.promise; } } });
  const task = env.run();
  await started.promise;
  env.back();
  pending.resolve();
  assert.equal((await task).status, 'cancelled');
  assert.deepEqual(env.calls, ['close']);
});

test('写文件中取消，不重试备用目录、不唤起安装器', async t => {
  const started = deferred(), pending = deferred();
  const env = fixture(t, { fs: { writeFile() { env.calls.push('write'); started.resolve(); return pending.promise; } } });
  const task = env.run();
  await started.promise;
  env.cancel();
  pending.resolve();
  assert.equal((await task).status, 'cancelled');
  assert.deepEqual(env.calls, ['write', 'close']);
});

test('成功下载校验后等待安装器返回才结束任务', async t => {
  const started = deferred(), pending = deferred();
  const env = fixture(t, { install() { started.resolve(); return pending.promise; } });
  let done = false;
  const task = env.run().then(result => { done = true; return result; });
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  pending.resolve();
  assert.equal((await task).status, 'done');
  assert.deepEqual(env.calls, ['write', 'close', 'install']);
});

test('所有线路校验失败，返回失败状态且不保存文件', async t => {
  const env = fixture(t, { fetch: async () => new Response('bad-apk') });
  const result = await env.run();
  assert.equal(result.status, 'error');
  assert.match(result.error, /校验失败/);
  assert.deepEqual(env.calls, ['alert', 'close']);
});
