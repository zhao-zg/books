/*
 * dm-update.js — content-addressed data update engine
 *
 * Responsibilities:
 *   - verify release.json -> manifest.json -> books-index.json (hash chain)
 *   - per-series shard manifests list the expected SHA-256/size of each book
 *   - compare local per-book metadata with the shard and produce a targeted plan
 *   - apply only changed, already-downloaded books; never delete removed books
 *   - write per-book metadata LAST, so an interrupted update is retried safely
 *
 * Book files are hashed as the exact raw JSON bytes on the server.  The
 * converted object stored in IndexedDB is never used for hashing.
 */
'use strict';

var _UPDATE_META_PREFIX = 'zl_meta:';
var _UPDATE_STATE_KEY = 'zl_update_state';
var _UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
var _updateAbortToken = 0;
var _updateActive = false;
var _updatePromise = null;
var _dmCheckPromise = null;
var _dmShardMapCache = {};
var _dmReleasePackCache = { at: 0, pack: null };
var _dmReleaseFailureCache = { at: 0, error: null };

// ── SHA-256 (WebCrypto when available, portable JS fallback otherwise) ──
var _SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

function _dmSha256Bytes(bytes) {
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
           0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var len = bytes.length;
  var paddedLen = (len + 9 + 63) & ~63;
  var data = new Uint8Array(paddedLen);
  data.set(bytes);
  data[len] = 0x80;
  var bitLen = len * 8;
  var hi = Math.floor(bitLen / 0x100000000);
  var lo = bitLen >>> 0;
  data[paddedLen - 8] = (hi >>> 24) & 0xff;
  data[paddedLen - 7] = (hi >>> 16) & 0xff;
  data[paddedLen - 6] = (hi >>> 8) & 0xff;
  data[paddedLen - 5] = hi & 0xff;
  data[paddedLen - 4] = (lo >>> 24) & 0xff;
  data[paddedLen - 3] = (lo >>> 16) & 0xff;
  data[paddedLen - 2] = (lo >>> 8) & 0xff;
  data[paddedLen - 1] = lo & 0xff;
  var W = new Array(64);
  for (var offset = 0; offset < paddedLen; offset += 64) {
    var i;
    for (i = 0; i < 16; i++) {
      W[i] = (data[offset + i * 4] << 24) |
             (data[offset + i * 4 + 1] << 16) |
             (data[offset + i * 4 + 2] << 8) |
             data[offset + i * 4 + 3];
    }
    for (i = 16; i < 64; i++) {
      var s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^
               ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
      var s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^
               ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (i = 0; i < 64; i++) {
      var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      var ch = (e & f) ^ ((~e) & g);
      var t1 = (h + S1 + ch + _SHA256_K[i] + W[i]) | 0;
      var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  var hex = '';
  for (var j = 0; j < 8; j++) {
    var word = H[j] >>> 0;
    hex += ('00000000' + word.toString(16)).slice(-8);
  }
  return hex;
}

function _dmToBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value);
    var encoded = unescape(encodeURIComponent(value));
    var out = new Uint8Array(encoded.length);
    for (var i = 0; i < encoded.length; i++) out[i] = encoded.charCodeAt(i);
    return out;
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value && value.buffer instanceof ArrayBuffer) {
    return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
  }
  return new Uint8Array(0);
}

function _dmBytesToText(bytes) {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  var binary = '';
  for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return decodeURIComponent(escape(binary));
}

function _dmSha256Hex(value) {
  var bytes = _dmToBytes(value);
  var subtle = win.crypto && win.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    return subtle.digest('SHA-256', bytes).then(function (buf) {
      var view = new Uint8Array(buf);
      var hex = '';
      for (var i = 0; i < view.length; i++) {
        hex += ('0' + view[i].toString(16)).slice(-2);
      }
      return hex;
    }).catch(function () {
      return _dmSha256Bytes(bytes);
    });
  }
  return Promise.resolve(_dmSha256Bytes(bytes));
}

// ── metadata ─────────────────────────────────────────────────────────────

function _dmMetaKey(bookId) { return _UPDATE_META_PREFIX + bookId; }

function _dmReadBookMeta(bookId) {
  return storeGet(_dmMetaKey(bookId));
}

function _dmWriteBookMeta(bookId, series, sha256, size, opts) {
  opts = opts || {};
  return storeSet(_dmMetaKey(bookId), {
    bookId: bookId,
    series: series || '',
    file: opts.file || '',
    sha256: sha256,
    size: size,
    dataVersion: opts.dataVersion || (win.BK_DATA_VERSION || ''),
    source: opts.source || 'download',
    updatedAt: Date.now()
  });
}

function _dmRemoveBookMeta(bookId) {
  return storeRemove(_dmMetaKey(bookId));
}

function _dmReadUpdateState() {
  return storeGet(_UPDATE_STATE_KEY).then(function (state) {
    return state && typeof state === 'object' ? state : {};
  });
}

function _dmWriteUpdateState(patch) {
  return _dmReadUpdateState().then(function (state) {
    var next = {};
    for (var k in state) if (Object.prototype.hasOwnProperty.call(state, k)) next[k] = state[k];
    for (var p in patch) if (Object.prototype.hasOwnProperty.call(patch, p)) next[p] = patch[p];
    return storeSet(_UPDATE_STATE_KEY, next);
  });
}

// ── network helpers ──────────────────────────────────────────────────────

function _dmClientHeaderOptions() {
  var opts = { cache: 'no-cache' };
  if (typeof _APP_CLIENT_HEADER !== 'undefined' && _APP_CLIENT_HEADER) {
    opts.headers = { 'X-BK-Client': _APP_CLIENT_HEADER };
  }
  return opts;
}

function _dmReadResponseBytes(r, onProgress, shouldAbort) {
  if (!r.ok) {
    var httpErr = new Error('HTTP ' + r.status);
    httpErr.status = r.status;
    throw httpErr;
  }
  var ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
  if (ct.indexOf('text/html') !== -1) {
    var htmlErr = new Error('HTML_RESPONSE');
    htmlErr._isHtmlResponse = true;
    throw htmlErr;
  }
  var total = parseInt((r.headers && r.headers.get && r.headers.get('Content-Length')) || '0', 10) || 0;
  if (!r.body || typeof r.body.getReader !== 'function') {
    return r.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      if (shouldAbort && shouldAbort()) {
        var cancelled = new Error('更新已取消');
        cancelled.code = ERR_CANCELLED;
        throw cancelled;
      }
      if (onProgress) onProgress(bytes.length, total || bytes.length);
      return bytes;
    });
  }
  var reader = r.body.getReader();
  var chunks = [];
  var received = 0;
  function pump() {
    return reader.read().then(function (result) {
      if (shouldAbort && shouldAbort()) {
        try { reader.cancel(); } catch (e) {}
        var err = new Error('更新已取消');
        err.code = ERR_CANCELLED;
        throw err;
      }
      if (result.done) {
        var all = new Uint8Array(received);
        var pos = 0;
        for (var i = 0; i < chunks.length; i++) {
          all.set(chunks[i], pos);
          pos += chunks[i].length;
        }
        return all;
      }
      received += result.value.length;
      if (onProgress) onProgress(received, total);
      chunks.push(result.value);
      return pump();
    });
  }
  return pump();
}

function _dmFetchBytes(urls, onProgress, shouldAbort) {
  var list = Array.isArray(urls) ? urls.slice() : [urls];
  var lastErr = null;
  function tryNext(index) {
    if (index >= list.length) {
      return Promise.reject(lastErr || new Error('没有可用的数据地址'));
    }
    if (shouldAbort && shouldAbort()) {
      var cancelled = new Error('更新已取消');
      cancelled.code = ERR_CANCELLED;
      return Promise.reject(cancelled);
    }
    return fetch(list[index], _dmClientHeaderOptions())
      .then(function (r) {
        return _dmReadResponseBytes(r, onProgress, shouldAbort);
      })
      .catch(function (err) {
        if (err && err.code === ERR_CANCELLED) throw err;
        lastErr = err;
        return tryNext(index + 1);
      });
  }
  return tryNext(0);
}

function _dmDataBases() {
  var bases = [];
  if (win.DataManager && typeof win.DataManager._getBaseUrls === 'function') {
    bases = win.DataManager._getBaseUrls() || [];
  } else if (typeof DATA_BASE_URLS !== 'undefined' && DATA_BASE_URLS.length) {
    bases = DATA_BASE_URLS.slice();
  }
  if (!bases.length) bases = ['./zl-data'];
  return bases.map(function (b) { return String(b || '').replace(/\/+$/, '') || '.'; });
}

function _dmStripDataSuffix(base) {
  return base.replace(/\/zl-data$/, '') || '.';
}

function _dmReleaseCandidates() {
  var bases = _dmDataBases();
  var out = [];
  var seen = {};
  function add(releaseUrl, dataBase, siteRoot) {
    if (seen[releaseUrl]) return;
    seen[releaseUrl] = true;
    out.push({ releaseUrl: releaseUrl, dataBase: dataBase, siteRoot: siteRoot });
  }
  for (var i = 0; i < bases.length; i++) {
    var base = bases[i];
    var root = _dmStripDataSuffix(base);
    var rootWithSlash = root === '.' ? '.' : root.replace(/\/+$/, '');
    add(base + '/release.json', base, rootWithSlash);
    add(rootWithSlash + '/release.json', base, rootWithSlash);
  }
  return out;
}

function _dmJoinPath(root, path) {
  path = String(path || '').replace(/^\/+/, '');
  if (!root || root === '.') return './' + path;
  return root.replace(/\/+$/, '') + '/' + path;
}

function _dmFetchReleaseAndManifest(shouldAbort) {
  var candidates = _dmReleaseCandidates();
  var lastErr = null;
  var sawReleaseDocument = false;
  var allNotFound = true;
  function tryCandidate(index) {
    if (index >= candidates.length) {
      if (!sawReleaseDocument && allNotFound) {
        var legacyErr = new Error('未找到 release.json（旧站点或尚未启用增量更新）');
        legacyErr.code = ERR_RELEASE_UNAVAILABLE;
        return Promise.reject(legacyErr);
      }
      return Promise.reject(lastErr || new Error('无法获取 release.json'));
    }
    var cand = candidates[index];
    return _dmFetchBytes([cand.releaseUrl], null, shouldAbort)
      .then(function (bytes) {
        // 只要镜像返回过 release 文档，后续的格式/哈希/分片问题都属于
        // 真实故障，不能再按“旧站点”静默降级。
        sawReleaseDocument = true;
        var release = JSON.parse(_dmBytesToText(bytes));
        if (!release || release.schema !== 1 || !release.dataVersion || !release.manifest ||
            !release.manifest.file || !release.manifest.sha256) {
          throw new Error('release.json 格式无效');
        }
        var manifestUrls = [_dmJoinPath(cand.siteRoot, release.manifest.file)];
        // Try data mirrors too (manifest.file starts with zl-data/).
        var bases = _dmDataBases();
        for (var i = 0; i < bases.length; i++) {
          var rel = String(release.manifest.file).replace(/^zl-data\//, '');
          manifestUrls.push(bases[i] + '/' + rel);
        }
        return _dmFetchBytes(manifestUrls, null, shouldAbort).then(function (manifestBytes) {
          if (release.manifest.size && manifestBytes.length !== release.manifest.size) {
            throw new Error('manifest.json 大小校验失败');
          }
          return _dmSha256Hex(manifestBytes).then(function (actualSha) {
            if (actualSha !== release.manifest.sha256) {
              throw new Error('manifest.json SHA-256 校验失败');
            }
            var manifest = JSON.parse(_dmBytesToText(manifestBytes));
            if (!manifest || manifest.schema !== 2 || manifest.dataVersion !== release.dataVersion) {
              throw new Error('manifest.json 与 release.json 不一致');
            }
            if (!manifest.index || !manifest.index.file || !manifest.index.sha256) {
              throw new Error('manifest.json 缺少索引信息');
            }
            var planBases = [];
            var seen = {};
            var ordered = [cand.dataBase].concat(_dmDataBases());
            for (var b = 0; b < ordered.length; b++) {
              if (!seen[ordered[b]]) { seen[ordered[b]] = true; planBases.push(ordered[b]); }
            }
            return {
              release: release,
              manifest: manifest,
              manifestUrl: manifestUrls[0],
              dataBase: cand.dataBase,
              siteRoot: cand.siteRoot,
              bases: planBases
            };
          });
        });
      })
      .catch(function (err) {
        if (err && err.code === ERR_CANCELLED) throw err;
        // 只有所有候选地址都明确返回 404/410 才能认定是旧站点；网络
        // 断连、500、HTML 响应等错误必须 fail closed。
        if (!err || (err.status !== 404 && err.status !== 410)) allNotFound = false;
        lastErr = err;
        // If manifest from this candidate was corrupt, try the next release mirror.
        return tryCandidate(index + 1);
      });
  }
  return tryCandidate(0);
}

/**
 * Short-lived cache used by whole-series/ZIP downloads: fetching release.json
 * and manifest.json once per book would add two requests per book.  Explicit
 * update checks always bypass this cache; a check that succeeds refreshes it.
 */
function _dmGetReleasePack(shouldAbort) {
  var now = Date.now();
  if (!shouldAbort && _dmReleasePackCache.pack &&
      now - _dmReleasePackCache.at < 60 * 1000) {
    return Promise.resolve(_dmReleasePackCache.pack);
  }
  if (!shouldAbort && _dmReleaseFailureCache.error &&
      now - _dmReleaseFailureCache.at < 60 * 1000) {
    return Promise.reject(_dmReleaseFailureCache.error);
  }
  return _dmFetchReleaseAndManifest(shouldAbort).then(function (pack) {
    _dmReleasePackCache = { at: Date.now(), pack: pack };
    _dmReleaseFailureCache = { at: 0, error: null };
    return pack;
  }).catch(function (err) {
    if (!shouldAbort && err && err.code === ERR_RELEASE_UNAVAILABLE) {
      _dmReleaseFailureCache = { at: Date.now(), error: err };
    }
    throw err;
  });
}

function _dmUrlList(plan, relPath, version) {
  var suffix = version ? ('?v=' + encodeURIComponent(version)) : ('?t=' + Date.now());
  var out = [];
  for (var i = 0; i < plan.bases.length; i++) {
    out.push(plan.bases[i].replace(/\/+$/, '') + '/' + String(relPath).replace(/^\/+/, '') + suffix);
  }
  return out;
}

function _dmFetchVerified(plan, relPath, expected, opts) {
  opts = opts || {};
  return _dmFetchBytes(_dmUrlList(plan, relPath, plan.manifest.dataVersion),
    opts.onProgress, opts.shouldAbort)
    .then(function (bytes) {
      if (expected && expected.size && bytes.length !== expected.size) {
        throw new Error('大小校验失败: ' + relPath);
      }
      return _dmSha256Hex(bytes).then(function (sha) {
        if (expected && expected.sha256 && sha !== expected.sha256) {
          throw new Error('SHA-256 校验失败: ' + relPath);
        }
        return { bytes: bytes, sha256: sha, size: bytes.length };
      });
    });
}

// ── planning ─────────────────────────────────────────────────────────────

function _dmFindShard(manifest, seriesId) {
  var shards = manifest.shards || [];
  for (var i = 0; i < shards.length; i++) {
    if (shards[i].series === seriesId) return shards[i];
  }
  return null;
}

function _dmFetchShard(plan, seriesId, shardDesc, opts) {
  return _dmFetchVerified(plan, shardDesc.file, shardDesc, opts).then(function (res) {
    var shard = JSON.parse(_dmBytesToText(res.bytes));
    var map = {};
    var books = shard.books || [];
    for (var i = 0; i < books.length; i++) map[books[i].id] = books[i];
    return { shard: shard, map: map };
  });
}

/**
 * Return the verified per-book hash map for a series.  Used by the initial
 * ZIP download path so every book extracted from a pack is still checked
 * against the same shard manifest that drives incremental updates.
 */
function getSeriesShardMap(seriesId) {
  return _dmGetReleasePack().then(function (plan) {
    var desc = _dmFindShard(plan.manifest, seriesId);
    if (!desc) {
      var missing = new Error('未找到系列分片校验表: ' + seriesId);
      missing.code = ERR_SHARD_UNAVAILABLE;
      return Promise.reject(missing);
    }
    var cacheKey = plan.manifest.dataVersion + ':' + seriesId;
    if (_dmShardMapCache[cacheKey]) return _dmShardMapCache[cacheKey].map;
    return _dmFetchShard(plan, seriesId, desc, {}).then(function (res) {
      _dmShardMapCache[cacheKey] = res;
      return res.map;
    });
  });
}

function checkForUpdates(opts) {
  opts = opts || {};
  var hotPlan = _hotCheckForUpdates(opts);
  if (hotPlan) return hotPlan;
  var shouldAbort = opts.shouldAbort || function () { return false; };
  var isAuto = !!opts.auto;

  if (isAuto) {
    if (win.__BK_LOCAL_DEV__) return Promise.resolve({ skipped: true, reason: 'local-dev' });
    if (!(win.BK && win.BK.shouldAllowNetworkRequest && win.BK.shouldAllowNetworkRequest())) {
      return Promise.resolve({ skipped: true, reason: 'network-disabled' });
    }
  }

  if (isAuto && opts.throttle !== false) {
    return _dmReadUpdateState().then(function (st) {
      if (st && st.lastAutoCheck && Date.now() - st.lastAutoCheck < _UPDATE_INTERVAL_MS) {
        return { skipped: true, reason: 'throttled' };
      }
      return _dmRunCheck(shouldAbort, isAuto);
    });
  }
  return _dmRunCheck(shouldAbort, isAuto);
}

// 单飞：PWA 刷新、设置页手动检查、自动检查可能同时触发。缓存进行中的
// 检查 Promise，避免两个调用同时写索引/清单并争抢 applyDataUpdate。
// 自动检查的节流在单飞之外完成，因此被节流的手动检查不会被误跳过。
function _dmRunCheck(shouldAbort, isAuto) {
  if (_dmCheckPromise) return _dmCheckPromise;

  var work = _dmFetchReleaseAndManifest(shouldAbort).then(function (pack) {
    if (!pack || pack.skipped) return pack;
    _dmReleasePackCache = { at: Date.now(), pack: pack };
    var plan = pack;
    var manifest = plan.manifest;
    var previousManifest = null;
    plan.dataVersion = manifest.dataVersion;

    // Index is verified as a whole before any per-book work.
    return _dmFetchVerified(plan, manifest.index.file, manifest.index, {
      shouldAbort: shouldAbort
    }).then(function (idxRes) {
      var index = JSON.parse(_dmBytesToText(idxRes.bytes));
      if (!index || !Array.isArray(index.books)) throw new Error('books-index.json 格式无效');
      plan.index = index;
      return storeGet(KEY_MANIFEST).then(function (localManifest) {
        previousManifest = localManifest || null;
        return storeSet(KEY_MANIFEST, manifest);
      });
    }).then(function () {
      return storeSet(KEY_INDEX, plan.index);
    }).then(function () {
      _cachedManifest = manifest;
      _cachedIndex = plan.index;
      win.BK_DATA_VERSION = manifest.dataVersion;
      console.log('[DataUpdate] 已校验并更新索引: dataVersion=' + manifest.dataVersion);
      return _dmReadUpdateState();
    }).then(function (state) {
      var previousVersion = (state && state.dataVersion) ||
        (previousManifest && previousManifest.dataVersion) || '';
      plan.previousVersion = previousVersion || '';
      plan.previousLegacyVersion = (previousManifest && previousManifest.version) || 0;
      var prevIndex = previousManifest && previousManifest.index;
      plan.indexChanged = !prevIndex ||
        prevIndex.sha256 !== manifest.index.sha256 ||
        prevIndex.file !== manifest.index.file;
      return getDownloadedIdsList();
    }).then(function (downloadedIds) {
      var indexById = {};
      var books = plan.index.books || [];
      for (var i = 0; i < books.length; i++) indexById[books[i].id] = books[i];

      var cityIds = [];
      for (var d = 0; d < downloadedIds.length; d++) {
        if (String(downloadedIds[d]).indexOf('imported-') !== 0) cityIds.push(downloadedIds[d]);
      }

      var seriesSet = {};
      for (var c = 0; c < cityIds.length; c++) {
        var entry = indexById[cityIds[c]];
        if (entry && entry.series) seriesSet[entry.series] = true;
      }

      var shardMap = {};
      var seriesIds = Object.keys(seriesSet);
      var chain = Promise.resolve();
      for (var s = 0; s < seriesIds.length; s++) {
        (function (seriesId) {
          chain = chain.then(function () {
            var desc = _dmFindShard(plan.manifest, seriesId);
            if (!desc) return null;
            return _dmFetchShard(plan, seriesId, desc, { shouldAbort: shouldAbort })
              .then(function (res) { shardMap[seriesId] = res; });
          });
        })(seriesIds[s]);
      }

      return chain.then(function () {
        plan.shards = shardMap;
        var toDownload = [];
        var legacy = [];
        var orphans = [];
        var upToDate = 0;
        var metaChain = Promise.resolve();
        for (var k = 0; k < cityIds.length; k++) {
          (function (bookId) {
            metaChain = metaChain.then(function () {
              var entry = indexById[bookId];
              if (!entry) {
                orphans.push({ bookId: bookId, series: '', reason: 'index-missing' });
                return null;
              }
              var seriesId = entry.series;
              var shard = shardMap[seriesId];
              var bookDesc = shard && shard.map[bookId];
              if (!bookDesc) {
                orphans.push({ bookId: bookId, series: seriesId, reason: 'file-missing' });
                return null;
              }
              return _dmReadBookMeta(bookId).then(function (meta) {
                if (!meta) {
                  // 旧版本只登记了已下载 ID，没有可验证的原始字节哈希。不能把它
                  // 当成最新，也不能在自动检查里静默重下整库；标记为待校验，
                  // 由用户手动“检查更新”时显式校验并更新。
                  legacy.push({
                    bookId: bookId,
                    series: seriesId,
                    file: bookDesc.file,
                    sha256: bookDesc.sha256,
                    size: bookDesc.size,
                    previous: null,
                    legacy: true
                  });
                } else if (meta.sha256 === bookDesc.sha256 && meta.size === bookDesc.size) {
                  upToDate++;
                } else {
                  toDownload.push({
                    bookId: bookId,
                    series: seriesId,
                    file: bookDesc.file,
                    sha256: bookDesc.sha256,
                    size: bookDesc.size,
                    previous: meta || null
                  });
                }
              });
            });
          })(cityIds[k]);
        }
        return metaChain.then(function () {
          plan.toDownload = toDownload;
          plan.legacy = legacy;
          plan.orphans = orphans;
          plan.upToDate = upToDate;
          plan.totalDownloaded = cityIds.length;
          plan.needUpdate = !!(plan.indexChanged || toDownload.length);
          var statePatch = {
            dataVersion: plan.manifest.dataVersion,
            indexVersion: plan.manifest.version
          };
          // 只有完整校验并成功构建计划后才记录节流时间；网络失败/取消
          // 不应该让自动检查被锁 6 小时。
          if (isAuto) statePatch.lastAutoCheck = Date.now();
          return Promise.all([
            _dmWriteUpdateState(statePatch),
            storeGet(KEY_MANIFEST)
          ]).then(function () {
            // 这里只记录“已校验的最新发布版本”。真正的应用完成标记由
            // PWA 在 applyDataUpdate 成功（无失败/取消）后写入 localStorage；
            // 否则下载失败会被误判为已更新，后续启动不再重试。
            try {
              document.dispatchEvent(new CustomEvent('zl:data-update-checked', {
                detail: {
                  dataVersion: plan.dataVersion,
                  needUpdate: plan.needUpdate,
                  toDownload: plan.toDownload.length,
                  legacy: plan.legacy.length,
                  orphans: plan.orphans.length
                }
              }));
            } catch (e) {}
            return plan;
          });
        });
      });
    });
  }).catch(function (err) {
    if (err && err.code === ERR_CANCELLED) throw err;
    console.warn('[DataUpdate] 检查更新失败', err);
    throw err;
  });

  _dmCheckPromise = work.then(function (plan) {
    _dmCheckPromise = null;
    return plan;
  }, function (err) {
    _dmCheckPromise = null;
    throw err;
  });
  return _dmCheckPromise;
}

function _dmDispatchUpdateEvent(name, detail) {
  try {
    document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
  } catch (e) {}
}

function applyDataUpdate(plan, opts) {
  opts = opts || {};
  if (plan && plan._hot) {
    var hotApply = _hotApplyDataUpdate(plan, opts);
    if (hotApply) return hotApply;
  }
  if (!plan || !plan.toDownload) {
    return Promise.resolve({ success: 0, failed: 0, errors: [], skipped: true });
  }
  var tasks = plan.toDownload.slice();
  if (opts.includeLegacy && plan.legacy && plan.legacy.length) {
    tasks = tasks.concat(plan.legacy);
  }
  if (!tasks.length) {
    _dmDispatchUpdateEvent('zl:data-updated', {
      dataVersion: plan.dataVersion, success: 0, failed: 0, background: !!opts.background
    });
    return Promise.resolve({ success: 0, failed: 0, errors: [] });
  }
  if (_updateActive) {
    // 并发调用（例如 PWA 刷新和设置页手动检查同时到达）排队执行而不是
    // 直接 BUSY。前一个任务完成后重新走 apply，updateOne 会先比对元数据，
    // 已更新的书不会再下载一遍。
    if (_updatePromise) {
      return _updatePromise.then(function () {
        return applyDataUpdate(plan, opts);
      }, function () {
        return applyDataUpdate(plan, opts);
      });
    }
    var busyErr = new Error('已有数据更新任务正在进行');
    busyErr.code = 'BUSY';
    return Promise.reject(busyErr);
  }

  _updateActive = true;
  var myToken = ++_updateAbortToken;
  var total = tasks.length;
  var success = 0;
  var failed = 0;
  var errors = [];
  var cancelled = false;
  var abort = function () {
    return myToken !== _updateAbortToken || (opts.shouldAbort && opts.shouldAbort());
  };

  function updateOne(task, index) {
    if (abort()) {
      var err = new Error('更新已取消');
      err.code = ERR_CANCELLED;
      return Promise.reject(err);
    }
    return _dmReadBookMeta(task.bookId).then(function (existing) {
      // 另一个排队的更新可能已经完成这本书；不要重复下载。
      if (existing && existing.sha256 === task.sha256 && existing.size === task.size) {
        return { skipped: true };
      }
      if (opts.onProgress) {
        opts.onProgress({ phase: 'download', index: index, total: total, bookId: task.bookId, percent: 0 });
      }
      return _dmFetchVerified(plan, task.file, {
        sha256: task.sha256,
        size: task.size
      }, {
        shouldAbort: abort,
        onProgress: function (received, totalBytes) {
          if (opts.onProgress) {
            opts.onProgress({
              phase: 'download', index: index, total: total, bookId: task.bookId,
              received: received, bytesTotal: totalBytes,
              percent: totalBytes > 0 ? Math.floor(received / totalBytes * 100) : 0
            });
          }
        }
      }).then(function (res) {
        var rawBook = JSON.parse(_dmBytesToText(res.bytes));
        if (!rawBook || (rawBook.id && String(rawBook.id) !== String(task.bookId))) {
          throw new Error('书籍 ID 与清单不一致: ' + task.bookId);
        }
        var converted = convertBookData(rawBook);
        // The validated file replaces the old body first; metadata is committed
        // last.  Correctness does not rely on async heap serialization: JS turns,
        // IndexedDB transactions and a single JS thread keep the ordering.
        return storeSet(KEY_BOOK_PREFIX + task.bookId, converted)
          .then(function () { return addDownloadedId(task.bookId); })
          .then(function () {
            buildContentIndex(converted);
            addToBookIndex(converted);
            _invalidateBookSizeCache();
            try { if (win.BKShelf && win.BKShelf.clearPurgedFlag) win.BKShelf.clearPurgedFlag(task.bookId); } catch (e) {}
            return _dmWriteBookMeta(task.bookId, task.series, task.sha256, task.size, {
              file: task.file,
              dataVersion: plan.dataVersion,
              source: 'update'
            });
          });
      });
    });
  }

  var maxConcurrent = Math.max(1, Math.min(3, opts.concurrency || 3));
  var cursor = 0;
  function worker() {
    if (cancelled || abort()) {
      cancelled = true;
      return Promise.resolve();
    }
    if (cursor >= total) return Promise.resolve();
    var idx = cursor++;
    var task = tasks[idx];
    return updateOne(task, idx).then(function () {
      success++;
      if (opts.onProgress) {
        opts.onProgress({ phase: 'done', index: idx, total: total, bookId: task.bookId, percent: 100 });
      }
    }).catch(function (err) {
      if (err && err.code === ERR_CANCELLED) {
        // 取消是协作式的：本 worker 停止，但必须等其它 worker 也退出后
        // 才能释放 _updateActive，避免旧任务还在写数据时新任务启动。
        cancelled = true;
        return;
      }
      failed++;
      errors.push({ id: task.bookId, error: (err && err.message) || String(err) });
      console.warn('[DataUpdate] 更新失败: ' + task.bookId, err);
      if (opts.onProgress) {
        opts.onProgress({ phase: 'error', index: idx, total: total, bookId: task.bookId, error: errors[errors.length - 1].error });
      }
    }).then(function () {
      return worker();
    });
  }

  var workers = [];
  for (var w = 0; w < Math.min(maxConcurrent, total); w++) workers.push(worker());

  var runPromise = Promise.all(workers).then(function () {
    _updateActive = false;
    var result = { success: success, failed: failed, errors: errors, cancelled: cancelled };
    _dmDispatchUpdateEvent('zl:data-updated', {
      dataVersion: plan.dataVersion, success: success, failed: failed,
      cancelled: cancelled, background: !!opts.background
    });
    return result;
  }).catch(function (err) {
    _updateActive = false;
    throw err;
  });

  _updatePromise = runPromise.then(function (result) {
    _updatePromise = null;
    return result;
  }, function (err) {
    _updatePromise = null;
    throw err;
  });
  return _updatePromise;
}

function cancelDataUpdate() {
  _updateAbortToken++;
  var cu = _hotContent();
  if (cu) cu.cancel();
}

function getDataUpdateState() {
  var cu = _hotContent();
  if (cu) {
    return cu.ready().then(function () {
      return { dataVersion: cu.currentDataVersion || '', checkedAt: Date.now() };
    });
  }
  return _dmReadUpdateState();
}

// ── 热更容器接入（与启动壳/共享内容引擎共用一套协议）──────────────────
// 在热更容器（APK 启动壳 / PWA /app/）内，内容统一由 window.CXHotUpdate
// 管理的 ContentUpdate 提供；旧 dm-update 的 release.json 链不再使用，
// 仅保留其对外 API 供 dm-index / 渲染层无缝调用。
function _hotContent() {
  if (!win.__CX_HOT_CONTAINER__) return null;
  var hu = win.CXHotUpdate;
  if (!hu || !hu.content) return null;
  return hu.content;
}

var _hotApplying = false;

function _hotCheckForUpdates(opts) {
  var cu = _hotContent();
  if (!cu) return null;
  opts = opts || {};
  var check = cu.check({
    auto: !!opts.auto,
    throttle: opts.throttle,
    shouldAbort: opts.shouldAbort,
  }).catch(function () { return null; });
  return check.then(function (cuPlan) {
    return cu.ready().then(function () {
      return cu.readJson('zl-data/books-index.json');
    }).then(function (index) {
      return { cuPlan: cuPlan, index: index };
    }, function () {
      return { cuPlan: cuPlan, index: null };
    });
  }).then(function (res) {
    var cuPlan = res.cuPlan;
    var index = res.index;
    if (!index || !Array.isArray(index.books)) {
      if (cuPlan && cuPlan.skipped) return cuPlan;
      return { skipped: true, reason: 'no-index' };
    }
    return storeGet(KEY_MANIFEST).then(function (localManifest) {
      localManifest = localManifest || {};
      var dv = (cuPlan && cuPlan.dataVersion) || cu.currentDataVersion || '';
      var localDv = localManifest.dataVersion || '';
      var needUpdate = !!(cuPlan && cuPlan.needUpdate) || localDv !== dv;
      return {
        _hot: true,
        _cuPlan: cuPlan,
        dataVersion: dv,
        manifest: {
          version: localManifest.version || 0,
          dataVersion: dv,
          index: { file: 'zl-data/books-index.json' }
        },
        index: index,
        indexChanged: localDv !== dv,
        needUpdate: needUpdate,
        toDownload: [],
        legacy: [],
        previousVersion: localDv,
        previousLegacyVersion: localManifest.version || 0
      };
    });
  });
}

function _hotApplyDataUpdate(plan, opts) {
  var cu = _hotContent();
  if (!cu) return null;
  opts = opts || {};
  _hotApplying = true;
  var cuPlan = plan._cuPlan;
  var chain = Promise.resolve();
  if (cuPlan && cuPlan.needUpdate) {
    chain = cu.apply(cuPlan, {
      background: !!opts.background,
      concurrency: opts.concurrency,
      onProgress: opts.onProgress,
      shouldAbort: opts.shouldAbort,
    });
  }
  return chain.then(function (result) {
    var cancelled = !!(result && result.cancelled);
    var failed = (result && result.failed) || 0;
    if (cancelled || failed > 0) {
      return {
        success: 0, failed: failed, cancelled: cancelled,
        errors: (result && result.errors) || []
      };
    }
    var dv = plan.dataVersion || cu.currentDataVersion || '';
    return cu.ready().then(function () {
      return cu.readJson('zl-data/books-index.json');
    }).then(function (index) {
      return index;
    }, function () {
      return plan.index || null;
    }).then(function (index) {
      var dm = win.DataManager;
      var purge = (dm && typeof dm.purgeDataCache === 'function')
        ? dm.purgeDataCache().catch(function () {})
        : Promise.resolve();
      return purge.then(function () {
        var mf = {
          version: (plan.manifest && plan.manifest.version) || 0,
          dataVersion: dv,
          index: { file: 'zl-data/books-index.json' }
        };
        win.BK_DATA_VERSION = dv;
        return storeSet(KEY_MANIFEST, mf).then(function () {
          if (index) return storeSet(KEY_INDEX, index);
        }).then(function () {
          try { _dmDispatchUpdateEvent('zl:data-updated', { dataVersion: dv, success: 0, failed: 0, background: !!opts.background }); } catch (e) {}
          return { success: 0, failed: 0, errors: [], cancelled: false };
        });
      });
    });
  }).then(function (res) {
    _hotApplying = false;
    return res;
  }, function (err) {
    _hotApplying = false;
    throw err;
  });
}

function _dmNotifyUpdate(detail) {
  if (!detail) return;
  var msg = '';
  if (detail.cancelled) {
    if (detail.success > 0) msg = '资源更新已停止，已完成 ' + detail.success + ' 本';
  } else if (detail.failed > 0 && detail.success > 0) {
    msg = '资源已更新 ' + detail.success + ' 本，' + detail.failed + ' 本稍后重试';
  } else if (detail.failed > 0) {
    msg = '资源更新失败（' + detail.failed + ' 本），稍后自动重试';
  } else if (detail.success > 0) {
    msg = '资源已更新（' + detail.success + ' 本），下次打开生效';
  }
  if (!msg) return;
  try {
    if (typeof _toast === 'function') _toast(msg);
    else if (win.BK && typeof win.BK.toast === 'function') win.BK.toast(msg);
  } catch (e) {}
}

function _dmNotifyLegacyOnce(plan) {
  if (!plan || !plan.legacy || !plan.legacy.length) return Promise.resolve();
  return _dmReadUpdateState().then(function (state) {
    if (state && state.legacyNotifiedVersion === plan.dataVersion) return null;
    try {
      if (typeof _toast === 'function') {
        _toast('发现 ' + plan.legacy.length + ' 本旧缓存待校验，可在设置中检查更新');
      }
    } catch (e) {}
    return _dmWriteUpdateState({ legacyNotifiedVersion: plan.dataVersion });
  });
}

/**
 * Periodic background check.  Only runs when BK.shouldAllowNetworkRequest()
 * (the existing auto-check switch) permits network access.  Already-downloaded
 * books that changed are updated in the background; new books are never
 * downloaded automatically and removed books are never deleted.
 */
function autoCheckDataUpdates(opts) {
  opts = opts || {};
  // 热更容器：自动检查与更新由 CXHotUpdate.checkForUpdates 统一管理（须用户确认，不静默应用）
  if (win.__CX_HOT_CONTAINER__) {
    return Promise.resolve({ skipped: true, reason: 'hot-container-managed' });
  }
  if (!(win.BK && win.BK.shouldAllowNetworkRequest && win.BK.shouldAllowNetworkRequest())) {
    return Promise.resolve({ skipped: true, reason: 'network-disabled' });
  }
  return checkForUpdates({ auto: true, throttle: opts.throttle, shouldAbort: opts.shouldAbort })
    .then(function (plan) {
      return _dmNotifyLegacyOnce(plan).then(function () { return plan; });
    })
    .then(function (plan) {
      if (!plan || plan.skipped || !plan.needUpdate) return plan;
      if (plan.indexChanged) _dmDispatchUpdateEvent('zl:index-updated');
      if (opts.autoApply === false) return plan;
      return applyDataUpdate(plan, {
        background: true,
        shouldAbort: opts.shouldAbort,
        onProgress: opts.onProgress
      }).then(function (result) {
        plan.applyResult = result;
        return plan;
      });
    });
}

// Update events drive a lightweight user notice.  The old `_toast` helper is
// defined by the renderer; dm-update may load first, so resolve it at event
// time instead of capturing it during startup.
(function () {
  if (typeof document === 'undefined' || !document.addEventListener) return;
  // 共享内容引擎在后台应用新内容后，清掉旧数据层的正文缓存并通知重绘；
  // 已下载的书会在下次打开时由引擎桶按需重新取回，用户导入书保留。
  document.addEventListener('cu:updated', function (event) {
    if (!win.__CX_HOT_CONTAINER__ || _hotApplying) return;
    var detail = (event && event.detail) || {};
    if (detail.namespace !== 'books' || !detail.dataVersion) return;
    win.BK_DATA_VERSION = detail.dataVersion;
    var dm = win.DataManager;
    if (dm && typeof dm.purgeDataCache === 'function') {
      dm.purgeDataCache().catch(function () {}).then(function () {
        try { document.dispatchEvent(new CustomEvent('zl:index-updated')); } catch (e) {}
      });
    }
  });
  document.addEventListener('zl:data-updated', function (event) {
    _dmNotifyUpdate(event && event.detail);
  });

  // Re-check when the app returns to the foreground.  autoCheckDataUpdates
  // applies its own switch/throttle gate, so this does not bypass the user's
  // "automatic update" preference or hammer the network on every tab switch.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (win.__BK_LOCAL_DEV__) return;
    autoCheckDataUpdates({ throttle: true }).catch(function (err) {
      if (err && err.code === ERR_CANCELLED) return;
      console.warn('[DataUpdate] 前台恢复检查失败:', err && err.message ? err.message : err);
    });
  });
})();
