/* SG / Bible / CX 共用的逐条合并。只持久化适配器列出的数据及其同步版本。 */
(function (win) {
    'use strict';
    var host = win.CX.sync;
    var app = win.CX.syncConfig;
    var storeName = 'stmn_sync_' + app.appId;
    var initialized = storeName + '_initialized';
    var store;
    var file = 'stmn-' + app.appId + '-v1.json';
    var busy = false;
    var LIMIT = 16 * 1024 * 1024;
    var MAX_TS = 8640000000000000;

    function check(ok) {
        if (!ok) throw new Error('同步包损坏、应用不匹配或数据格式不受支持，未覆盖数据');
    }

    function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
    function own(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

    // 对象属性顺序不代表一次编辑。相同版本的并发修改也需要在所有设备上有相同排序。
    function canonical(value) {
        return JSON.stringify(value, function (key, item) {
            if (!object(item)) return item;
            var sorted = Object.create(null);
            Object.keys(item).sort().forEach(function (name) { sorted[name] = item[name]; });
            return sorted;
        });
    }

    function validateKey(key) {
        check(key && key.length <= 2048 && !['__proto__', 'prototype', 'constructor'].includes(key));
    }

    function unpack(packet) {
        check(object(packet) && packet.app === app.appId && packet.version === 1 && object(packet.records));
        var records = Object.create(null);
        Object.keys(packet.records).forEach(function (key) {
            validateKey(key);
            var row = packet.records[key];
            check(object(row) && Object.keys(row).length === 2 && Number.isSafeInteger(row.ts) && row.ts > 0 && row.ts <= MAX_TS);
            if (row.deleted === true) {
                check(!own(row, 'value'));
                records[key] = { ts: row.ts, deleted: true };
            } else {
                check(!own(row, 'deleted') && own(row, 'value') && app.valid(key, row.value));
                records[key] = { ts: row.ts, value: row.value };
            }
        });
        return records;
    }

    function packet(records) { return { version: 1, app: app.appId, records: records }; }

    function parse(text) {
        check(typeof text === 'string' && text.length <= LIMIT && new TextEncoder().encode(text).byteLength <= LIMIT);
        var data;
        try { data = JSON.parse(text); } catch (_) { check(false); }
        return unpack(data);
    }

    function encode(records) {
        var text = JSON.stringify(packet(records));
        check(new TextEncoder().encode(text).byteLength <= LIMIT);
        return text;
    }

    async function remember(rows) {
        await store.setItem('baseline', packet(rows));
        win.localStorage.setItem(initialized, '1');
    }

    async function snapshot() {
        if (!win.localforage) throw new Error('本地存储组件未加载，请刷新后重试');
        if (!store) store = win.localforage.createInstance({ name: storeName, storeName: 'records' });
        // 恢复出厂时可能只清了 localStorage。此时旧 IndexedDB 副本不能当作逐条删除的依据。
        var baseline = win.localStorage.getItem(initialized) === '1' ? await store.getItem('baseline') : null;
        var rows = baseline === null ? Object.create(null) : unpack(baseline);
        var data = await app.read();
        check(object(data));
        var now = Date.now();
        Object.keys(data).forEach(function (key) {
            validateKey(key);
            var value = data[key];
            check(app.valid(key, value));
            var prior = rows[key];
            if (prior && !prior.deleted && canonical(prior.value) === canonical(value)) return;
            // 新设备的未标时旧数据不是“刚刚编辑”；不能按首次同步时间盖掉已有的编辑。
            var raw = app.timestamp && app.timestamp(key, value);
            var ts = Number.isSafeInteger(raw) && raw > 0 ? raw : (baseline ? now : 1);
            if (prior) ts = Math.max(prior.ts + 1, ts > prior.ts ? ts : now);
            check(ts <= MAX_TS);
            rows[key] = { ts: ts, value: value };
        });
        Object.keys(rows).forEach(function (key) {
            if (!rows[key].deleted && !own(data, key)) {
                rows[key] = { ts: Math.min(MAX_TS, Math.max(now, rows[key].ts + 1)), deleted: true };
            }
        });
        return { rows: rows, data: data };
    }

    function merge(local, incoming) {
        var rows = Object.assign(Object.create(null), local);
        Object.keys(incoming).forEach(function (key) {
            var a = rows[key], b = incoming[key];
            if (!a || b.ts > a.ts || (b.ts === a.ts && (b.deleted || (!a.deleted && canonical(b.value) > canonical(a.value))))) {
                rows[key] = b;
            }
        });
        var data = Object.create(null);
        Object.keys(rows).forEach(function (key) { if (!rows[key].deleted) data[key] = rows[key].value; });
        if (app.normalize) {
            // 业务层可裁剪超出历史容量的记录、删除无主进度，不能直接写任意存储键。
            data = app.normalize(data);
            check(object(data));
            Object.keys(data).forEach(function (key) { check(rows[key] && !rows[key].deleted && app.valid(key, data[key])); });
            Object.keys(rows).forEach(function (key) {
                if (!rows[key].deleted && !own(data, key)) rows[key] = { ts: Math.min(MAX_TS, rows[key].ts + 1), deleted: true };
            });
        }
        if (app.validateAll) app.validateAll(data);
        return { rows: rows, data: data };
    }

    async function apply(before, next) {
        var changed = canonical(before.data) !== canonical(next.data);
        if (canonical(await app.read()) !== canonical(before.data)) {
            throw new Error('本机数据在同步期间已变化，请重试');
        }
        try {
            if (changed) await app.write(next.data, before.data);
            await remember(next.rows);
        } catch (err) {
            if (changed) {
                try { await app.write(before.data, next.data); }
                catch (_) { throw new Error('保存和回滚均失败，请检查本机存储空间后重试：' + err.message); }
            }
            throw err;
        }
        if (changed) host.onChange();
        return changed;
    }

    async function exclusive(work) {
        if (busy) throw new Error('同步进行中，请稍后重试');
        busy = true;
        try {
            var locks = win.navigator && win.navigator.locks;
            if (locks) return await locks.request('stmn-sync-' + app.appId, work);
            return await work();
        } finally { busy = false; }
    }

    // 与 Books 复用 DataChannel 接口；小应用发送带 app 标识的 UTF-8 JSON，不需要 ZIP 依赖。
    host.SyncCore = {
        generateZipBytes: function () {
            return exclusive(async function () {
                var local = await snapshot();
                var bytes = new TextEncoder().encode(encode(local.rows));
                await remember(local.rows);
                return bytes;
            });
        },
        importFromZip: function (buffer) {
            return exclusive(async function () {
                check(buffer && buffer.byteLength <= LIMIT);
                var incoming = parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
                var local = await snapshot();
                var merged = merge(local.rows, incoming);
                encode(merged.rows); // 两份合并后也必须能再次发出。
                await apply(local, merged);
                return { success: Object.keys(merged.data).length, failed: 0, skipped: 0, errors: [] };
            });
        }
    };

    host.syncDav = function (config) {
        return exclusive(async function () {
            var dav = host.dav;
            var info;
            try { info = await dav.downloadFile(config, { remotePath: file }); }
            catch (err) { if (err.status !== 404) throw err; }
            var remote = info ? parse(info.text) : Object.create(null);
            var local = await snapshot();
            var merged = merge(local.rows, remote);
            var pushed = canonical(merged.rows) !== canonical(remote);
            if (pushed) {
                var conditions = info ? { 'If-Match': info.etag } : { 'If-None-Match': '*' };
                var body = encode(merged.rows);
                // 先记住本次实际发送的本机版本。即使 PUT 回包丢失，途中删掉的记录也能被下一次识别。
                await remember(local.rows);
                // 必须先提交远端；412/断网时绝不把过期的合并结果写回本机。
                await dav.uploadFile(config, file, body, 'application/json', null, conditions);
            }
            return { pushed: pushed, changed: await apply(local, merged), empty: !info && !pushed };
        });
    };
})(window);
