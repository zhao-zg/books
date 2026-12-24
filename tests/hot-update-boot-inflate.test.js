'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

function loadBoot() {
  const file = path.join(__dirname, '..', 'src', 'boot', 'shell-updater.js');
  const code = fs.readFileSync(file, 'utf8');
  const store = {};
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Uint8Array,
    ArrayBuffer,
    DataView,
    TextEncoder,
    TextDecoder,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    location: { pathname: '/run/', protocol: 'https:', href: 'https://example.com/run/' },
    navigator: { userAgent: 'node-test' },
    document: undefined,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: file });
  return { SU: sandbox.ShellUpdater, sandbox: sandbox };
}

test('启动壳内置 inflateRaw 能解压 stored / fixed / dynamic DEFLATE 块', () => {
  const { SU } = loadBoot();
  assert.equal(typeof SU._inflateRaw, 'function');
  const samples = [
    Buffer.from('hello world 你好世界'),
    Buffer.from('abc'.repeat(20000)),
    Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37 + 11) & 255)),
  ];
  for (const input of samples) {
    [0, 1, 6, 9].forEach((level) => {
      const compressed = zlib.deflateRawSync(input, { level });
      const out = Buffer.from(SU._inflateRaw(new Uint8Array(compressed)));
      assert.deepEqual(out, input, `level=${level} len=${input.length}`);
    });
  }
});

test('启动壳 inflateRaw 对损坏数据抛出错误', () => {
  const { SU } = loadBoot();
  assert.throws(() => SU._inflateRaw(new Uint8Array([0x07])));
  assert.throws(() => SU._inflateRaw(new Uint8Array([])));
});

test('启动壳 markBootOk 只清除当前运行壳对应的 pending', async () => {
  const { SU, sandbox } = loadBoot();
  const ls = sandbox.localStorage;
  ls.setItem('cu_shell_current', JSON.stringify({ shellVersion: 'v1' }));
  ls.setItem('cu_shell_pending', JSON.stringify({ shellVersion: 'v2', attempts: 1 }));
  await SU.markBootOk();
  assert.equal(JSON.parse(ls.getItem('cu_shell_pending')).shellVersion, 'v2');
  ls.setItem('cu_shell_current', JSON.stringify({ shellVersion: 'v2' }));
  await SU.markBootOk();
  assert.equal(ls.getItem('cu_shell_pending'), null);
});

test('启动壳 cleanup 只保留当前、上一版本与 pending 壳', async () => {
  const { SU, sandbox } = loadBoot();
  const ls = sandbox.localStorage;
  ls.setItem('cu_shell_current', JSON.stringify({ shellVersion: 'v2' }));
  ls.setItem('cu_shell_previous', JSON.stringify({ shellVersion: 'v1' }));
  ls.setItem('cu_shell_pending', JSON.stringify({ shellVersion: 'v4' }));
  const names = ['cu-shell-v1', 'cu-shell-v2', 'cu-shell-v3', 'cu-shell-v4', 'cu-shell-meta', 'cu-data-sg-v2'];
  const deleted = [];
  sandbox.caches = {
    keys: async () => names.slice(),
    delete: async (name) => { deleted.push(name); const i = names.indexOf(name); if (i >= 0) names.splice(i, 1); return true; },
  };
  const removed = await SU.cleanup();
  assert.deepEqual(removed, ['v3']);
  assert.deepEqual(deleted, ['cu-shell-v3']);
  assert.ok(names.includes('cu-shell-v1') && names.includes('cu-shell-v2') && names.includes('cu-shell-v4'));
  assert.ok(names.includes('cu-shell-meta') && names.includes('cu-data-sg-v2'));
});
