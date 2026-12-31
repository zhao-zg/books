// 用两个独立存储和真正的 HTTP 请求回归三款应用共用的记录合并协议。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const modules = ['src/static/js/shared/sync/dav.js', 'shared/sync/records.js'].map(file =>
    new vm.Script(readFileSync(join(__dirname, '..', file), 'utf8'), { filename: file }));
const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const json = value => JSON.parse(new TextDecoder().decode(value));
const packet = records => ({ version: 1, app: 'sg', records });
const clone = value => JSON.parse(JSON.stringify(value));

function client(data = {}, appId = 'sg') {
    const storage = new Map();
    const state = { data, changes: 0, writes: 0, baseline: null };
    const store = {
        getItem: async () => clone(state.baseline),
        setItem: async (_, value) => {
            if (state.full) throw new Error('空间不足');
            state.baseline = clone(value);
        }
    };
    const config = {
        appId, read: async () => clone(state.data),
        valid: (key, value) => /^[abc]$/.test(key) && typeof value === 'string',
        write: async next => {
            state.writes++;
            state.data = clone(next);
            if (state.writeError) { state.writeError = false; throw new Error('写失败'); }
        }
    };
    const win = state.win = {
        CX: { syncConfig: config, sync: { onChange() { state.changes++; } } },
        localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), clear: () => storage.clear() },
        localforage: { createInstance: () => store },
        fetch, btoa, atob, navigator: {}
    };
    const context = vm.createContext({ window: win, URL, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout });
    modules.forEach(script => script.runInContext(context));
    state.host = win.CX.sync;
    state.config = config;
    state.core = state.host.SyncCore;
    return state;
}

async function serve(t) {
    const dav = { files: new Map(), puts: 0, requests: [] };
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const part of req) chunks.push(part);
        const body = Buffer.concat(chunks);
        dav.requests.push({ url: req.url, method: req.method, headers: req.headers });
        const old = dav.files.get(req.url);
        if (req.method === 'MKCOL') return res.writeHead(req.url.endsWith('bk-sync/') ? 201 : 405).end();
        if (req.method === 'GET') {
            if (!old) return res.writeHead(404).end();
            return res.writeHead(200, old.etag ? { ETag: old.etag } : {}).end(old.body);
        }
        if (req.method !== 'PUT') return res.writeHead(405).end();
        if (dav.beforePut) dav.beforePut();
        if (dav.conflict || (old ? req.headers['if-match'] !== old.etag : req.headers['if-none-match'] !== '*')) {
            return res.writeHead(412).end();
        }
        const etag = '"v' + (++dav.puts) + '"';
        dav.files.set(req.url, { body, etag });
        res.writeHead(201, { ETag: etag }).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    dav.url = 'http://127.0.0.1:' + server.address().port + '/dav/';
    return dav;
}

test('WebDAV 双端独立新增、合并、删除和无变更重放；同目录按应用隔离', async t => {
    const remote = await serve(t);
    const a = client({ a: '甲' }), b = client({ b: '乙' }), c = client({}, 'cx');
    await a.host.syncDav(remote);
    await b.host.syncDav(remote);
    assert.deepEqual(b.data, { a: '甲', b: '乙' });
    await a.host.syncDav(remote);
    assert.deepEqual(a.data, b.data);
    assert.equal(remote.puts, 2);
    delete b.data.a;
    await b.host.syncDav(remote);
    await a.host.syncDav(remote);
    assert.deepEqual(a.data, { b: '乙' });
    assert.equal(remote.puts, 3);
    await c.host.syncDav(remote);
    assert.deepEqual(c.data, {});
    assert.equal(remote.requests.at(-1).url, '/dav/stmn-cx-v1.json');
});

test('WebDAV 412 不导入远端、不推进远端版本，下一轮重新读取合并', async t => {
    const remote = await serve(t);
    const a = client({ a: '甲' }), b = client({ b: '乙' });
    await a.host.syncDav(remote);
    remote.conflict = true;
    await assert.rejects(b.host.syncDav(remote), { status: 412 });
    assert.equal(b.writes, 0);
    remote.conflict = false;
    await b.host.syncDav(remote);
    assert.deepEqual(b.data, { a: '甲', b: '乙' });
});

test('首次上传期间删除的条目不应在重试时被远端旧值恢复', async t => {
    const remote = await serve(t);
    const a = client({ a: '甲' }), b = client({ b: '乙' });
    await a.host.syncDav(remote);
    remote.beforePut = () => { delete b.data.b; };
    await assert.rejects(b.host.syncDav(remote), /本机数据/);
    remote.beforePut = null;
    await b.host.syncDav(remote);
    assert.deepEqual(b.data, { a: '甲' });
    await a.host.syncDav(remote);
    assert.deepEqual(a.data, b.data);
});

test('损坏 JSON、非 404、缺弱 ETag 均不能造成盲写', async t => {
    const remote = await serve(t);
    const a = client({ a: '甲' });
    const path = '/dav/stmn-sg-v1.json';
    remote.files.set(path, { body: '{' });
    await assert.rejects(a.host.syncDav(remote), /损坏/);
    for (const etag of [undefined, 'W/"weak"']) {
        remote.files.set(path, { body: bytes(packet({})), etag });
        await assert.rejects(a.host.syncDav(remote), /ETag/);
    }
    a.win.fetch = async () => new Response(null, { status: 403 });
    await assert.rejects(a.host.syncDav(remote), { status: 403 });
    assert.ok(remote.requests.every(r => r.method === 'GET'));
    assert.equal(a.writes, 0);
});

test('局域网首次冲突顺序稳定，重复导入无副作用，较新的删除双向传播', async () => {
    const a = client({ a: 'one', b: '0' }), b = client({ a: 'two' });
    const x = await a.core.generateZipBytes(), y = await b.core.generateZipBytes();
    await a.core.importFromZip(y);
    await b.core.importFromZip(x);
    assert.deepEqual(a.data, b.data);
    await a.core.importFromZip(y);
    assert.equal(a.changes, 1);
    delete a.data.a;
    await b.core.importFromZip(await a.core.generateZipBytes());
    await b.core.importFromZip(y);
    assert.deepEqual(b.data, { b: '0' });
});

test('清空本机存储不把出厂重置当成远端全删', async () => {
    const a = client({ a: 'one', b: '0' });
    const original = await a.core.generateZipBytes();
    a.win.localStorage.clear();
    a.data = {};
    await a.core.importFromZip(original);
    assert.deepEqual(a.data, { a: 'one', b: '0' });
});

test('跨应用和未知字段一律先拒绝，损坏数据不触发写操作', async () => {
    const a = client();
    for (const p of [await client({ a: 'a' }, 'bible').core.generateZipBytes(),
        bytes(packet({ secret: { ts: 1, value: 'x' } })), bytes(packet({ a: { ts: 1, deleted: true, value: 'x' } })),
        bytes(packet({ a: { ts: 1, value: 42 } })), new Uint8Array([255, 255])]) {
        await assert.rejects(a.core.importFromZip(p));
    }
    assert.equal(a.writes, 0);
    assert.equal(a.changes, 0);
});

test('业务存储或版本保存失败时反向回滚，不报告成功', async () => {
    const a = client({ a: 'one' });
    const b = client({ b: 'two' });
    const data = await b.core.generateZipBytes();
    for (const prop of ['writeError', 'full']) {
        a[prop] = true;
        await assert.rejects(a.core.importFromZip(data), /写失败|空间不足/);
        assert.deepEqual(a.data, { a: 'one' });
        assert.equal(a.changes, 0);
    }
});

test('历史截断记录写入删除标记，不能由旧设备重新添加', async () => {
    const a = client({ a: '甲' });
    a.config.normalize = data => { if (data.b) delete data.a; return data; };
    await a.core.importFromZip(bytes(packet({ b: { ts: 2, value: '乙' } })));
    const data = json(await a.core.generateZipBytes());
    assert.deepEqual(a.data, { b: '乙' });
    assert.equal(data.records.a.deleted, true);
    assert.ok(data.records.a.ts > 1);
});

test('并行导入被阻止；同一时刻的删除胜过修改', async () => {
    const a = client({ a: '甲' });
    const pending = a.core.importFromZip(bytes(packet({ a: { ts: 1, deleted: true } })));
    await assert.rejects(a.core.generateZipBytes(), /进行中/);
    await pending;
    assert.deepEqual(a.data, {});
});

test('Books 传输层逐级创建目录，UTF-8 认证及二进制原样往返', async t => {
    const remote = await serve(t);
    const { dav } = client().host;
    const cfg = { url: remote.url, username: '测试', password: ' p ' };
    await dav.ensureRemotePath(cfg, '我的 书/bk-sync');
    assert.deepEqual(remote.requests.map(r => r.method), ['MKCOL', 'MKCOL']);
    assert.equal(remote.requests[0].url, '/dav/' + encodeURIComponent('我的 书') + '/');
    assert.equal(remote.requests[0].headers.authorization, 'Basic ' + Buffer.from('测试: p ').toString('base64'));
    const data = new Uint8Array([80, 75, 0, 255, 128]);
    const remotePath = '我的 书/bk-sync/test.zip';
    await dav.uploadFile(cfg, remotePath, data, 'application/zip', null, { 'If-None-Match': '*' });
    const got = await dav.downloadFile(cfg, { remotePath });
    assert.deepEqual(new Uint8Array(got.arrayBuffer), data);
    assert.equal(got.etag, '"v1"');
});

test('拒绝预设、未解密、明文传输、含凭据的地址与非法目录', () => {
    const { dav } = client().host;
    for (const cfg of [{ preset: true }, { unreadable: true }, { url: 'http://server.test/' },
        { url: 'https://user@server.test/' }, { url: 'https://server.test/?q=foo' }]) {
        assert.throws(() => dav.validate({ url: 'https://server.test/', ...cfg }, 'dir'));
    }
    assert.throws(() => dav.validate({ url: 'https://server.test/' }, '/dir/../file'));
});

test('Android CapacitorHttp 读 JSON 对象、ZIP base64 和条件请求', async () => {
    const { host: { dav }, win } = client();
    const requests = [];
    win.navigator.userAgent = 'Android 14';
    win.Capacitor = { getPlatform: () => 'android', Plugins: { CapacitorHttp: { request: async opts => {
        requests.push(opts);
        return { headers: { eTag: '"v2"' }, status: 200, data: opts.responseType === 'arraybuffer' ? 'AAF/' : { version: 2 } };
    } } } };
    const cfg = { url: 'https://example.invalid/' };
    const { text, etag } = await dav.downloadFile(cfg, { remotePath: 'x.json' });
    assert.equal(text, '{"version":2}');
    assert.equal(etag, '"v2"');
    const { arrayBuffer } = await dav.downloadFile(cfg, { remotePath: 'x.zip' });
    assert.deepEqual(Array.from(new Uint8Array(arrayBuffer)), [0, 1, 127]);
    await dav.uploadFile(cfg, 'x.zip', arrayBuffer, 'application/zip', null, { 'If-Match': etag });
    assert.equal(requests[2].dataType, 'file');
    assert.equal(requests[2].data, 'AAF/');
    assert.equal(requests[2].headers['If-Match'], etag);
    assert.ok(requests.every(r => r.disableRedirects));
});
