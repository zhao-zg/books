/**
 * Books WebDAV 双向增量同步。配置由 WebDavManager 读取，网络只用 STMNSyncDav。
 *
 * bk-sync/manifest-v2.json → {version:2, books:{id:{ts, size, file, signature}}}
 * 先创建不可变 ZIP，再用强 ETag 条件提交清单。提交冲突必须重新拉取、合并数据，
 * 不能只合并清单或覆盖同名 ZIP。未提交的包不影响读者；不删除并发读者可能使用的旧包。
 * 首次只读迁移 v1 的 manifest.json 和 <bookId>.zip，防止旧客户端无条件覆盖新数据。
 */
(function (win) {
    'use strict';

    var MANIFEST_VERSION = 2;
    var REMOTE_DIR = (win.STMN_SYNC_CONFIG && win.STMN_SYNC_CONFIG.remoteBase) || 'bk-sync';
    var MANIFEST_NAME = 'manifest-v2.json';
    var MAX_ATTEMPTS = 3;

    // 兼容旧的时间戳辅助 API；实际同步还要比较完整用户数据（笔记变化不一定更新 lastReadTs）。
    function computeDiff(localManifest, remoteManifest) {
        var local = (localManifest && localManifest.books) || {};
        var remote = (remoteManifest && remoteManifest.books) || {};
        var pull = [], push = [];
        new Set(Object.keys(local).concat(Object.keys(remote))).forEach(function (id) {
            var localTs = Number(local[id] && local[id].ts) || 0;
            var remoteTs = Number(remote[id] && remote[id].ts) || 0;
            if (localTs > remoteTs) push.push(id);
            if (remoteTs > localTs) pull.push(id);
        });
        return { pull: pull, push: push };
    }

    function emptyManifest() {
        return { version: MANIFEST_VERSION, lastSyncTs: 0, books: {} };
    }

    function buildLocalManifest() {
        var result = emptyManifest();
        result.lastSyncTs = Date.now();
        var shelf = win.BKShelf && win.BKShelf.all ? win.BKShelf.all() : [];
        shelf.forEach(function (rec) {
            var id = rec && (rec.bookId || rec.id);
            if (!id) return;
            var ts = Number(win.localStorage.getItem('bk_lastread_ts:' + id));
            if (ts > 0) result.books[id] = { ts: ts };
        });
        return result;
    }

    function validId(id) {
        return typeof id === 'string' && id && id !== '.' && id !== '..' &&
            !/[\x00-\x1f\\/]/.test(id) && !Object.prototype.hasOwnProperty.call(Object.prototype, id);
    }

    function validEntry(rec, version) {
        if (!rec || !Number.isSafeInteger(rec.ts) || rec.ts < 0) return false;
        if (rec.size != null && (!Number.isSafeInteger(rec.size) || rec.size < 0)) return false;
        if (version === 1) return true;
        if (!rec.size || typeof rec.file !== 'string' || !/^data-[a-z0-9-]+\.zip$/.test(rec.file)) return false;
        return rec.signature == null || (typeof rec.signature === 'string' && /^[0-9a-f]{64}$/.test(rec.signature));
    }

    // 旧调用方使用宽松解析；网络读取明确传入版本，无法解析绝不视作一个新目录。
    function parseRemoteManifest(json, expectedVersion) {
        try {
            var parsed = JSON.parse(json.replace(/^\uFEFF/, ''));
            if (!parsed || !parsed.books || typeof parsed.books !== 'object' || Array.isArray(parsed.books)) {
                throw new Error('缺少 books');
            }
            if (!expectedVersion) return parsed;
            if (parsed.version !== expectedVersion) throw new Error('不支持的版本');
            Object.keys(parsed.books).forEach(function (id) {
                if (!validId(id) || !validEntry(parsed.books[id], expectedVersion)) {
                    throw new Error('无效的书籍条目');
                }
            });
            return parsed;
        } catch (err) {
            if (expectedVersion) throw new Error('远端同步清单无效，已停止同步：' + (err.name === 'SyntaxError' ? 'JSON 格式错误' : err.message));
            return emptyManifest();
        }
    }

    function serializeRemoteManifest(manifest) {
        return JSON.stringify(manifest || emptyManifest(), null, 2);
    }

    function mergeManifest(remote, bookId, ts, size) {
        remote = remote || emptyManifest();
        if (!remote.books) remote.books = {};
        remote.books[bookId] = { ts: ts, size: size };
        remote.lastSyncTs = Date.now();
        return remote;
    }

    function directory(config, remoteBase) {
        return [config.startPath || '', remoteBase || REMOTE_DIR].join('/').split('/').filter(Boolean).join('/');
    }

    function transport(config) {
        if (!config) throw new Error('未配置 WebDAV 服务器');
        if (config.preset) throw new Error('公共书库不能用作私人同步服务器');
        if (!win.STMNSyncDav) throw new Error('WebDAV 同步传输组件未加载');
        return win.STMNSyncDav;
    }

    async function readManifest(config, base, name, version) {
        var info;
        try {
            info = await transport(config).downloadFile(config, { name: name, remotePath: base + '/' + name });
        } catch (err) {
            if (err.status === 404) return null;
            throw err;
        }
        var manifest = parseRemoteManifest(info && info.text, version);
        if (version === 2 && !/^"[^"\r\n]*"$/.test(info.etag)) {
            throw new Error('未取得清单的强 ETag，已停止同步。跨域服务器需公开 ETag 响应头');
        }
        return { manifest: manifest, etag: info.etag };
    }

    async function uploadZip(config, base, bytes) {
        if (!bytes || !bytes.byteLength) throw new Error('同步 ZIP 为空');
        var file = 'data-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '.zip';
        await transport(config).uploadFile(config, base + '/' + file, bytes, 'application/zip', null,
            { 'If-None-Match': '*' });
        return { ok: true, size: bytes.byteLength, file: file };
    }

    function checkTarget(isCurrent) {
        if (isCurrent && !isCurrent()) throw new Error('同步目标已变更，已停止同步');
    }

    async function pushBook(config, bookId, remoteBase, snapshots, isCurrent) {
        var dav = transport(config);
        if (!validId(bookId)) throw new Error('bookId 无效');
        var base = directory(config, remoteBase);
        if (!snapshots) await dav.ensureRemotePath(config, base);
        var bytes = await win.BK.SyncCore.generateZipBytes('data', { bookIds: [bookId], snapshots: snapshots });
        checkTarget(isCurrent);
        return uploadZip(config, base, bytes);
    }

    async function downloadZip(config, entry) {
        var info = await transport(config).downloadFile(config, entry);
        var buffer = info && info.arrayBuffer;
        if (!buffer || !buffer.byteLength || (entry.size && buffer.byteLength !== entry.size)) {
            throw new Error('下载失败：ZIP 为空、非二进制或长度与清单不符');
        }
        return buffer;
    }

    async function importZip(buffer, id, includeSnapshot) {
        if (!validId(id)) throw new Error('bookId 无效');
        var result = await win.BK.SyncCore.importFromZip(buffer, { expectedBookId: id, includeSnapshot: !!includeSnapshot });
        var first = result && result.errors && result.errors[0];
        if (!result || result.failed || first) throw new Error((first && first.error) || '同步包导入失败');
        if (result.skipped) return { ok: false, skipped: true, snapshot: result.snapshot };
        if (result.success !== 1) throw new Error('同步包未导入指定书籍');
        return includeSnapshot ? { ok: true, snapshot: result.snapshot } : { ok: true };
    }

    async function pullBook(config, entry) {
        if (!entry) throw new Error('entry 缺失');
        return importZip(await downloadZip(config, entry), entry.bookId || entry.name.replace(/\.zip$/i, ''));
    }

    // 同步指纹只包含可同步字段；入架时间等本机元数据、集合枚举顺序不能触发回传。
    function canonical(key, value) {
        if (!value || typeof value !== 'object') return value;
        if (Array.isArray(value)) {
            if (!/^(bookmarks|highlights|chapterReads|pdfBookmarks|pdfHighlights)$/.test(key)) return value;
            return value.slice().sort(function (a, b) {
                var x = String(a && (a.id || a.key || a.page) || a), y = String(b && (b.id || b.key || b.page) || b);
                return x < y ? -1 : x > y ? 1 : 0;
            });
        }
        var out = Object.create(null);
        Object.keys(value).sort().forEach(function (k) { out[k] = value[k]; });
        return out;
    }

    // 显式清空/取消后可能只剩对应的修改时间，必须保留在指纹和初次推送条件中。
    function shelfValues(rec) {
        if (!rec) return [];
        return [rec.note, rec.rating, !!rec.finished, rec.completedAt, !!rec.favorite, rec.favoriteTs,
            !!rec.pinned, rec.pinnedTs, rec.noteUpdatedAt, rec.ratingUpdatedAt, rec.finishedUpdatedAt,
            rec.favoriteUpdatedAt, rec.pinnedUpdatedAt];
    }

    async function signature(snapshot) {
        // 旧 v4 包可能省略空集合，PDF 数组也可能以 JSON 字符串或数组出现。
        var data = Object.assign({ schema: 4, bookmarks: [], highlights: [], scroll: {} }, snapshot.userData);
        ['pdfBookmarks', 'pdfHighlights'].forEach(function (key) {
            if (typeof data[key] !== 'string') return;
            try { data[key] = JSON.parse(data[key]); }
            catch (_) { throw new Error('PDF 书签或批注格式错误'); }
        });
        var json = JSON.stringify([shelfValues(snapshot.shelf), data], canonical);
        if (!win.crypto || !win.crypto.subtle) throw new Error('计算同步指纹需要安全环境，请使用 HTTPS 或更新应用');
        var digest = await win.crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
        return Array.from(new Uint8Array(digest), function (n) { return n.toString(16).padStart(2, '0'); }).join('');
    }

    // 空书架占位项本身不上传，但不能要求有 lastReadTs：PDF、笔记及删除记录也会独立更新。
    function hasData(snapshot) {
        var data = snapshot.userData;
        return shelfValues(snapshot.shelf).some(Boolean) || Object.keys(data).some(function (k) {
            var value = data[k];
            return k !== 'schema' && value != null && (typeof value !== 'object' || Object.keys(value).length);
        });
    }

    function readCheckpoint(key) {
        try { return JSON.parse(win.localStorage.getItem(key)) || {}; }
        catch (_) { return {}; }
    }

    // 导入时本地保留没有版本的旧笔记、同一时间的不同位置。回传时对称地保留
    // 已发布值，不能因同步其它字段就把两份冲突记录来回覆盖，也不修改本地快照。
    function forPublication(local, remote) {
        var shelf = Object.assign({}, local.shelf), incoming = remote.shelf || {};
        ['note', 'rating', 'finished', 'favorite', 'pinned'].forEach(function (field) {
            var clock = field + 'UpdatedAt';
            if (shelf[clock] || incoming[clock] || !incoming[field]) return;
            shelf[field] = incoming[field];
            if (field === 'finished') shelf.completedAt = incoming.completedAt;
            if (field === 'favorite' || field === 'pinned') shelf[field + 'Ts'] = incoming[field + 'Ts'];
        });
        var data = Object.assign({}, local.userData), published = remote.userData;
        if ((Number(data.lastReadTs) || 0) === (Number(published.lastReadTs) || 0)) {
            if (published.progress != null) data.progress = published.progress;
            if (published.pdfPos != null) data.pdfPos = published.pdfPos;
            if (published.scroll) data.scroll = Object.assign({}, data.scroll, published.scroll);
        }
        return { shelf: shelf, userData: data };
    }

    async function syncBook(ctx, id) {
        if (!validId(id)) throw new Error('bookId 无效');
        var rec = ctx.entries[id], previous = ctx.saved[id], snapshots = ctx.local;
        var snapshot = snapshots[id];
        if (!rec && !hasData(snapshot)) return;
        var sig = snapshot && await signature(snapshot);
        var localSig = sig;
        var dirty = snapshot && (!previous || previous.signature !== sig);
        var skipped = false;
        // 本地恢复旧备份后，检查点可能还在；不能据此把已同步过的新进度覆盖成旧值。
        var regressed = rec && snapshot && (Number(snapshot.userData.lastReadTs) || 0) < rec.ts;
        var known = !ctx.legacy && rec && previous && previous.file === rec.file;
        if (known && snapshot && rec.signature && !dirty && !regressed) {
            ctx.next[id] = previous;
            return;
        }
        // 检查点只证明曾见过这个包，不证明本机仍保有其中所有记录。即使阅读时间没变，
        // 恢复部分备份也可能丢失书签或删除标记。对有变化的书先合并原包，再决定是否发布。
        if (rec) {
            if (ctx.opts.onProgress) ctx.opts.onProgress('pull', id);
            var name = ctx.legacy ? id + '.zip' : rec.file;
            var buffer = await downloadZip(ctx.config, { name: name, remotePath: ctx.base + '/' + name, size: rec.size });
            checkTarget(ctx.opts.isCurrent);
            var imported = await importZip(buffer, id, true);
            if (imported.skipped) {
                ctx.result.skipped++;
                if (!ctx.legacy) return;
                // 旧包可能夹带正文和其它书架信息，必须用已校验的单书快照重新打包。
                if (!imported.snapshot) throw new Error('缺少旧版单书快照，无法安全迁移');
                skipped = true;
                snapshots = Object.create(null);
                snapshots[id] = imported.snapshot;
            } else {
                // 仅核对已见过的版本不算拉取；若核对时补回了丢失的记录，则仍报告本机更新。
                if (!known || !snapshot) ctx.pulled.add(id);
                // 纯拉取只确认下载的版本，不把下载/合并期间的本地编辑误记为已同步，
                // 也不逐书重复扫描整库。仅冲突、缺指纹、旧包迁移需要重新采集合并结果。
                if (!ctx.legacy && rec.signature && !dirty && !(previous && previous.diverged)) {
                    ctx.next[id] = { file: rec.file, signature: rec.signature };
                    return;
                }
                snapshots = await ctx.core.collectBookSnapshots([id]);
                if (!snapshots[id]) throw new Error('导入后未找到本地书籍');
                localSig = await signature(snapshots[id]);
                if (localSig !== sig) ctx.pulled.add(id);
                if (imported.snapshot) snapshots[id] = forPublication(snapshots[id], imported.snapshot);
            }
            sig = await signature(snapshots[id]);
        }
        var checkpoint = { signature: localSig, diverged: localSig !== sig };
        if (!ctx.legacy && rec && rec.signature && sig === rec.signature) {
            checkpoint.file = rec.file;
            ctx.next[id] = checkpoint;
            return;
        }
        if (ctx.opts.onProgress) ctx.opts.onProgress('push', id);
        var upload = await pushBook(ctx.config, id, ctx.opts.remoteBase, snapshots, ctx.opts.isCurrent);
        var ts = Number(snapshots[id].userData.lastReadTs);
        if (!Number.isSafeInteger(ts) || ts < 0) ts = 0;
        ctx.remote.books[id] = { ts: ts, file: upload.file, size: upload.size, signature: sig };
        if (!skipped) {
            checkpoint.file = upload.file;
            ctx.next[id] = checkpoint;
            ctx.staged++;
        }
    }

    async function sync(config, opts) {
        opts = opts || {};
        if (!config) {
            var manager = win.WebDavManager;
            if (manager && manager.ensureCryptoReady) await manager.ensureCryptoReady();
            config = manager && manager.getSyncConfig && manager.getSyncConfig();
        }
        var dav = transport(config);
        var core = win.BK.SyncCore;
        if (!core || !core.collectBookSnapshots) throw new Error('同步数据组件未加载');
        var base = directory(config, opts.remoteBase);
        var key = 'bk_sync_dav_v2:' + JSON.stringify([config.id || config.url, base]);
        var saved = readCheckpoint(key);
        var pulled = new Set();
        for (var attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            checkTarget(opts.isCurrent);
            var state = await readManifest(config, base, MANIFEST_NAME, 2);
            var legacy = !state && await readManifest(config, base, 'manifest.json', 1);
            var remote = state ? state.manifest : emptyManifest();
            var entries = legacy ? legacy.manifest.books : remote.books;
            var local = await core.collectBookSnapshots();
            var ids = new Set(Object.keys(entries).concat(Object.keys(local)));
            var next = Object.create(null);
            var result = { pulled: 0, pushed: 0, skipped: 0, errors: [] };
            var ctx = { config: config, opts: opts, base: base, core: core, legacy: !!legacy, entries: entries,
                local: local, remote: remote, saved: saved, next: next, result: result, pulled: pulled, staged: 0 };
            if (!state && !legacy && ids.size) await dav.ensureRemotePath(config, base);

            for (var id of ids) {
                checkTarget(opts.isCurrent);
                try {
                    await syncBook(ctx, id);
                } catch (err) {
                    result.errors.push({ id: id, error: err.message || String(err) });
                }
            }
            checkTarget(opts.isCurrent);
            result.pulled = pulled.size;
            // v1 → v2 整体切换，迁移不完整时不发布残缺的新清单。
            if (legacy && result.errors.length) return result;
            if (ctx.staged || (legacy && Object.keys(entries).length)) {
                remote.lastSyncTs = Date.now();
                try {
                    await dav.uploadFile(config, base + '/' + MANIFEST_NAME, serializeRemoteManifest(remote),
                        'application/json', null, state ? { 'If-Match': state.etag } : { 'If-None-Match': '*' });
                    result.pushed = ctx.staged;
                } catch (err) {
                    if (err.status === 412 && attempt < MAX_ATTEMPTS) continue;
                    result.errors.push({ id: '_manifest', error: '同步清单提交失败：' + (err.message || String(err)) });
                    return result;
                }
            }
            // 只有清单提交成功后才能推进本地检查点，失败的书下次重新合并。
            try { win.localStorage.setItem(key, JSON.stringify(next)); }
            catch (err) { result.errors.push({ id: '_local', error: '同步检查点保存失败：' + err.message }); }
            return result;
        }
    }

    win.BK = win.BK || {};
    win.BK.SyncWebDAV = {
        computeDiff: computeDiff,
        buildLocalManifest: buildLocalManifest,
        parseRemoteManifest: parseRemoteManifest,
        serializeRemoteManifest: serializeRemoteManifest,
        mergeManifest: mergeManifest,
        pushBook: pushBook,
        pullBook: pullBook,
        sync: sync,
        REMOTE_DIR: REMOTE_DIR,
        MANIFEST_VERSION: MANIFEST_VERSION
    };
})(window);
