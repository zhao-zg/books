/*
 * content-update.js — 共用内容热更引擎（四端逐字节同哈希副本）
 *
 * 协议（docs/hot-update-design.md §4.2）：
 *   content/release.json     schema 1，绑定 manifest 的 sha256+size
 *   content/manifest.json    schema 2，shards[] + packs[]
 *   content/manifests/*.json schema 1，items[{id,file,sha256,size}]
 *
 * 对外 API（window.ContentUpdate）：
 *   const cu = new ContentUpdate({ namespace, baseUrls, releasePath, storage, clientHeaders });
 *   cu.check({ force, auto, throttle, shouldAbort })  -> plan
 *   cu.apply(plan, { groups, onProgress, shouldAbort, background, concurrency })
 *   cu.readText(path) / cu.readJson(path) / cu.readBlob(path)
 *   cu.getStatus() / cu.cancel()
 *   事件：document 上的 cu:checked / cu:progress / cu:updated / cu:failed
 *
 * 存储适配器接口：getMeta(key)/setMeta(key,val)/putAsset(path,bytes,meta)/
 * getAsset(path)/deleteAsset(path)/listAssets()
 */
(function () {
  'use strict';

  var CU_VERSION = '1.0.0';
  var ERR_CANCELLED = 'CANCELLED';

  // ── SHA-256（WebCrypto 优先，纯 JS 兜底，兼容无 crypto.subtle 的 WebView）──
  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function sha256Bytes(bytes) {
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
        var t1 = (h + S1 + ch + SHA256_K[i] + W[i]) | 0;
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

  function toBytes(value) {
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

  function bytesToText(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(binary));
  }

  function sha256Hex(value) {
    var bytes = toBytes(value);
    var subtle = typeof crypto !== 'undefined' && crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      return subtle.digest('SHA-256', bytes).then(function (buf) {
        var view = new Uint8Array(buf);
        var hex = '';
        for (var i = 0; i < view.length; i++) hex += ('0' + view[i].toString(16)).slice(-2);
        return hex;
      }).catch(function () { return sha256Bytes(bytes); });
    }
    return Promise.resolve(sha256Bytes(bytes));
  }

  function joinUrl(base, rel) {
    base = String(base || '').replace(/\/+$/, '');
    rel = String(rel || '').replace(/^\/+/, '');
    if (!base || base === '.') return './' + rel;
    return base + '/' + rel;
  }

  function trimSlash(base) {
    return String(base || '').replace(/\/+$/, '') || '.';
  }

  function isSafeRelPath(path) {
    var p = String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!p || p.indexOf('\0') !== -1) return false;
    var parts = p.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '..') return false;
    }
    return true;
  }

  var _jszipPromise = null;
  function ensureContentJSZip() {
    if (typeof window !== 'undefined' && window.JSZip) return Promise.resolve(window.JSZip);
    if (_jszipPromise) return _jszipPromise;
    _jszipPromise = new Promise(function (resolve, reject) {
      if (typeof document === 'undefined') {
        reject(new Error('JSZip 不可用'));
        return;
      }
      var script = document.createElement('script');
      var base = (document.baseURI || '').replace(/\/+$/, '');
      script.src = (base ? base : '.') + '/vendor/jszip.min.js';
      script.async = true;
      script.onload = function () {
        if (typeof window !== 'undefined' && window.JSZip) resolve(window.JSZip);
        else { _jszipPromise = null; reject(new Error('JSZip 加载失败')); }
      };
      script.onerror = function () {
        _jszipPromise = null;
        reject(new Error('JSZip 加载失败'));
      };
      (document.head || document.documentElement).appendChild(script);
    });
    return _jszipPromise;
  }

  function dispatch(name, detail) {
    try {
      if (typeof document !== 'undefined' && document.dispatchEvent) {
        document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
    } catch (e) {}
  }

  function isCancelled(err) {
    return !!(err && err.code === ERR_CANCELLED);
  }

  // ── 默认存储适配器：Cache Storage 内容桶 cu-data-<ns>-<dataVersion> ──────
  function CacheStorageAdapter(namespace) {
    this.namespace = namespace || 'app';
    this.version = 'seed';
    this.bucket = 'cu-data-' + this.namespace + '-' + this.version;
    this.metaBucket = 'cu-meta-' + this.namespace;
    this.memBucket = null;
    this.memMeta = {};
    this.memAssets = {};
    this._memMode = (typeof caches === 'undefined' || !caches.open);
  }

  CacheStorageAdapter.prototype.useVersion = function (version) {
    this.version = version || 'seed';
    this.bucket = 'cu-data-' + this.namespace + '-' + this.version;
  };

  CacheStorageAdapter.prototype._open = function (name) {
    if (this._memMode) return Promise.resolve(null);
    return caches.open(name);
  };

  CacheStorageAdapter.prototype._assetKey = function (path) {
    return 'https://cu.local/' + this.namespace + '/' + String(path).replace(/^\/+/, '');
  };

  CacheStorageAdapter.prototype.getMeta = function (key) {
    var self = this;
    if (this._memMode) return Promise.resolve(this.memMeta[key] || null);
    return this._open(this.metaBucket).then(function (cache) {
      return cache.match('https://cu.local/__meta__/' + encodeURIComponent(key)).then(function (res) {
        if (!res) return null;
        return res.json().catch(function () { return null; });
      });
    }).catch(function () {
      try {
        var raw = localStorage.getItem('cu_meta_' + self.namespace + '_' + key);
        return raw ? JSON.parse(raw) : null;
      } catch (e) { return null; }
    });
  };

  CacheStorageAdapter.prototype.setMeta = function (key, value) {
    var self = this;
    if (this._memMode) { this.memMeta[key] = value; return Promise.resolve(); }
    try { localStorage.setItem('cu_meta_' + this.namespace + '_' + key, JSON.stringify(value)); } catch (e) {}
    return this._open(this.metaBucket).then(function (cache) {
      return cache.put(
        'https://cu.local/__meta__/' + encodeURIComponent(key),
        new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
      );
    }).catch(function () { return undefined; });
  };

  CacheStorageAdapter.prototype.putAsset = function (path, bytes, meta) {
    var self = this;
    var payload = bytes instanceof Uint8Array ? bytes : toBytes(bytes);
    if (this._memMode) { this.memAssets[path] = payload; return Promise.resolve(); }
    return this._open(this.bucket).then(function (cache) {
      var headers = { 'Content-Type': (meta && meta.contentType) || 'application/octet-stream' };
      if (meta && meta.sha256) headers['X-Cu-Sha256'] = meta.sha256;
      return cache.put(self._assetKey(path), new Response(payload, { headers: headers }));
    });
  };

  CacheStorageAdapter.prototype.getAsset = function (path) {
    var self = this;
    if (this._memMode) {
      var memVal = this.memAssets[path];
      return Promise.resolve(memVal ? memVal.slice ? memVal.slice() : memVal : null);
    }
    return this._open(this.bucket).then(function (cache) {
      return cache.match(self._assetKey(path));
    }).then(function (res) {
      if (!res) return null;
      return res.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }).catch(function () { return null; });
  };

  CacheStorageAdapter.prototype.deleteAsset = function (path) {
    var self = this;
    if (this._memMode) { delete this.memAssets[path]; return Promise.resolve(); }
    return this._open(this.bucket).then(function (cache) {
      return cache.delete(self._assetKey(path));
    }).catch(function () { return false; });
  };

  CacheStorageAdapter.prototype.listAssets = function () {
    var self = this;
    if (this._memMode) return Promise.resolve(Object.keys(this.memAssets));
    return this._open(this.bucket).then(function (cache) {
      return cache.keys().then(function (reqs) {
        var prefix = 'https://cu.local/' + self.namespace + '/';
        var out = [];
        for (var i = 0; i < reqs.length; i++) {
          var url = reqs[i].url || String(reqs[i]);
          var idx = url.indexOf(prefix);
          if (idx !== -1) out.push(decodeURIComponent(url.slice(idx + prefix.length)));
        }
        return out;
      });
    }).catch(function () { return []; });
  };

  CacheStorageAdapter.prototype.listVersions = function () {
    if (this._memMode || typeof caches === 'undefined' || typeof caches.keys !== 'function') {
      return Promise.resolve([this.version]);
    }
    var prefix = 'cu-data-' + this.namespace + '-';
    return caches.keys().then(function (keys) {
      var out = [];
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf(prefix) === 0) out.push(keys[i].slice(prefix.length));
      }
      return out;
    }).catch(function () { return []; });
  };

  CacheStorageAdapter.prototype.deleteVersion = function (version) {
    if (!version || version === this.version) return Promise.resolve(false);
    if (this._memMode || typeof caches === 'undefined' || typeof caches.delete !== 'function') {
      return Promise.resolve(false);
    }
    return caches.delete('cu-data-' + this.namespace + '-' + version).catch(function () { return false; });
  };

  // ── 引擎 ────────────────────────────────────────────────────────────────
  function ContentUpdate(options) {
    options = options || {};
    this.namespace = options.namespace || 'app';
    this.currentDataVersion = '';
    this.baseUrls = (options.baseUrls && options.baseUrls.length) ? options.baseUrls.slice() : ['./'];
    this.releasePath = options.releasePath || 'content/release.json';
    this.verify = options.verify !== false;
    this.clientHeaders = options.clientHeaders || null;
    this.throttleMs = options.throttleMs || (6 * 60 * 60 * 1000);
    this.storage = options.storage || new CacheStorageAdapter(this.namespace);
    this.onAssetStored = typeof options.onAssetStored === 'function' ? options.onAssetStored : null;
    this.networkAllowed = typeof options.networkAllowed === 'function'
      ? options.networkAllowed
      : function () {
          if (typeof window !== 'undefined' && window.BK && typeof window.BK.shouldAllowNetworkRequest === 'function') {
            return !!window.BK.shouldAllowNetworkRequest();
          }
          return true;
        };
    this._checkPromise = null;
    this._readyPromise = null;
    this._applyActive = false;
    this._applyPromise = null;
    this._applyToken = 0;
  }

  /**
   * 读取上次成功应用的内容版本并切换到对应缓存桶。
   * 读取类接口（_ensureAsset/getStatus）以及业务端 fetch 拦截都会先等待它，
   * 否则外层壳更新后首次启动会误读旧桶里的数据。
   */
  ContentUpdate.prototype.ready = function () {
    var self = this;
    if (!this._readyPromise) {
      this._readyPromise = Promise.all([
        this.storage.getMeta('state'),
        this.storage.getMeta('index'),
      ]).then(function (res) {
        var state = res[0] || {};
        var index = res[1] || {};
        var ver = state.appliedVersion || index.dataVersion || '';
        if (ver && typeof self.storage.useVersion === 'function') {
          self.storage.useVersion(ver);
        }
        self.currentDataVersion = ver || 'seed';
        return ver || 'seed';
      }).catch(function () { return 'seed'; });
    }
    return this._readyPromise;
  };

  ContentUpdate.prototype._headers = function () {
    var headers = {};
    if (typeof this.clientHeaders === 'function') {
      try { headers = Object.assign({}, this.clientHeaders() || {}); } catch (e) {}
    } else if (this.clientHeaders && typeof this.clientHeaders === 'object') {
      headers = Object.assign({}, this.clientHeaders);
    }
    return headers;
  };

  ContentUpdate.prototype._fetchBytes = function (urls, onProgress, shouldAbort) {
    var self = this;
    var list = Array.isArray(urls) ? urls.slice() : [urls];
    var lastErr = null;
    function tryNext(index) {
      if (index >= list.length) {
        return Promise.reject(lastErr || new Error('没有可用的内容地址'));
      }
      if (shouldAbort && shouldAbort()) {
        var cErr = new Error('更新已取消');
        cErr.code = ERR_CANCELLED;
        return Promise.reject(cErr);
      }
      var init = { cache: 'no-cache', headers: Object.assign({}, self._headers()) };
      return fetch(list[index], init).then(function (r) {
        if (!r.ok) {
          var httpErr = new Error('HTTP ' + r.status + ': ' + list[index]);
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
              var e2 = new Error('更新已取消'); e2.code = ERR_CANCELLED; throw e2;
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
              var ce = new Error('更新已取消'); ce.code = ERR_CANCELLED; throw ce;
            }
            if (result.done) {
              var all = new Uint8Array(received);
              var pos = 0;
              for (var i = 0; i < chunks.length; i++) { all.set(chunks[i], pos); pos += chunks[i].length; }
              return all;
            }
            received += result.value.length;
            if (onProgress) onProgress(received, total);
            chunks.push(result.value);
            return pump();
          });
        }
        return pump();
      }).catch(function (err) {
        if (isCancelled(err)) throw err;
        lastErr = err;
        return tryNext(index + 1);
      });
    }
    return tryNext(0);
  };

  ContentUpdate.prototype._manifestDirs = function (release, candidate) {
    var bases = [];
    var seen = {};
    function add(base) {
      if (!base || base === '.') base = '.';
      if (!seen[base]) { seen[base] = true; bases.push(base); }
    }
    add(candidate);
    var self = this;
    this.baseUrls.forEach(function (b) { add(trimSlash(b)); });
    return bases;
  };

  ContentUpdate.prototype._fetchRelease = function (shouldAbort, contentSchema) {
    var self = this;
    var candidates = [];
    this.baseUrls.forEach(function (b) { candidates.push(trimSlash(b)); });
    var lastErr = null;
    var sawRelease = false;
    var allPlainNotFound = true;

    function tryCandidate(index) {
      if (index >= candidates.length) {
        if (!sawRelease && allPlainNotFound) {
          var legacyErr = new Error('未找到内容清单 ' + self.releasePath + '（旧站点或尚未启用内容热更）');
          legacyErr.code = 'RELEASE_UNAVAILABLE';
          return Promise.reject(legacyErr);
        }
        return Promise.reject(lastErr || new Error('无法获取内容清单'));
      }
      var base = candidates[index];
      var releaseUrl = joinUrl(base, self.releasePath);
      return self._fetchBytes([releaseUrl], null, shouldAbort).then(function (bytes) {
        sawRelease = true;
        var release = JSON.parse(bytesToText(bytes));
        if (!release || release.schema !== 1 || !release.dataVersion || !release.manifest ||
            !release.manifest.file || !release.manifest.sha256) {
          throw new Error('content/release.json 格式无效');
        }
        if (contentSchema && contentSchema.length && contentSchema.indexOf(release.schema) === -1) {
          var schemaErr = new Error('当前应用壳不支持该内容协议版本');
          schemaErr.code = 'CONTENT_SCHEMA_UNSUPPORTED';
          throw schemaErr;
        }
        var bases = [];
        var seenBases = {};
        [base].concat(self.baseUrls.map(trimSlash)).forEach(function (b) {
          if (!seenBases[b]) { seenBases[b] = true; bases.push(b); }
        });
        return { release: release, base: base, bases: bases };
      }).catch(function (err) {
        if (isCancelled(err)) throw err;
        if (err && err.code === 'CONTENT_SCHEMA_UNSUPPORTED') throw err;
        if (!err || (err.status !== 404 && err.status !== 410)) allPlainNotFound = false;
        lastErr = err;
        return tryCandidate(index + 1);
      });
    }
    return tryCandidate(0);
  };

  ContentUpdate.prototype._fetchReleaseAndManifest = function (shouldAbort, contentSchema) {
    var self = this;
    return this._fetchRelease(shouldAbort, contentSchema).then(function (pack) {
      var release = pack.release;
      var base = pack.base;
      var manifestUrls = [];
      var seen = {};
      function addManifestUrl(u) { if (!seen[u]) { seen[u] = true; manifestUrls.push(u); } }
      addManifestUrl(joinUrl(base, release.manifest.file));
      self.baseUrls.forEach(function (b) {
        addManifestUrl(joinUrl(trimSlash(b), release.manifest.file));
      });
      return self._fetchBytes(manifestUrls, null, shouldAbort).then(function (manifestBytes) {
        if (release.manifest.size && manifestBytes.length !== release.manifest.size) {
          throw new Error('manifest.json 大小校验失败');
        }
        return sha256Hex(manifestBytes).then(function (actualSha) {
          if (self.verify && actualSha !== release.manifest.sha256) {
            throw new Error('manifest.json SHA-256 校验失败');
          }
          var manifest = JSON.parse(bytesToText(manifestBytes));
          if (!manifest || manifest.schema !== 2 || !manifest.dataVersion ||
              manifest.dataVersion !== release.dataVersion) {
            throw new Error('manifest.json 与 release.json 不一致');
          }
          return {
            release: release,
            manifest: manifest,
            base: base,
            bases: pack.bases,
          };
        });
      });
    });
  };

  ContentUpdate.prototype._fetchVerified = function (pack, relPath, expected, opts) {
    opts = opts || {};
    var self = this;
    var suffix = pack.release && pack.release.dataVersion
      ? ('?v=' + encodeURIComponent(pack.release.dataVersion)) : ('?t=' + Date.now());
    var urls = pack.bases.map(function (b) {
      return joinUrl(b, relPath) + suffix;
    });
    return this._fetchBytes(urls, opts.onProgress, opts.shouldAbort).then(function (bytes) {
      if (expected && expected.size && bytes.length !== expected.size) {
        throw new Error('大小校验失败: ' + relPath);
      }
      return sha256Hex(bytes).then(function (sha) {
        if (self.verify && expected && expected.sha256 && sha !== expected.sha256) {
          throw new Error('SHA-256 校验失败: ' + relPath);
        }
        return { bytes: bytes, sha256: sha, size: bytes.length };
      });
    });
  };

  ContentUpdate.prototype._readState = function () {
    var self = this;
    return this.storage.getMeta('state').then(function (state) {
      return state && typeof state === 'object' ? state : {};
    });
  };

  ContentUpdate.prototype._writeState = function (patch) {
    var self = this;
    return this.storage.getMeta('state').then(function (state) {
      var next = Object.assign({}, state || {});
      Object.assign(next, patch);
      return self.storage.setMeta('state', next);
    });
  };

  // 轻量探测：只取 release.json，不拉 manifest / 分片清单，用于自动检查减少请求。
  ContentUpdate.prototype._runReleaseOnlyCheck = function (opts, shouldAbort, isAuto) {
    var self = this;
    return this._fetchRelease(shouldAbort, opts.contentSchema).then(function (pack) {
      var release = pack.release;
      return self._readState().then(function (state) {
        var current = (state && state.appliedVersion) || self.currentDataVersion || '';
        var needUpdate = !!release.dataVersion && release.dataVersion !== current;
        var plan = {
          namespace: self.namespace,
          dataVersion: release.dataVersion,
          release: release,
          manifest: null,
          base: pack.base,
          bases: pack.bases,
          items: [],
          toDownload: [],
          upToDate: needUpdate ? 0 : 1,
          needUpdate: needUpdate,
          releaseOnly: true,
          totalBytes: (release.manifest && release.manifest.size) || 0,
          groups: {},
          previousVersion: current,
        };
        var patch = {
          checkedVersion: release.dataVersion,
          checkedAt: Date.now(),
          appliedVersion: current,
        };
        if (isAuto) patch.lastAutoCheck = Date.now();
        return self._writeState(patch).then(function () {
          dispatch('cu:checked', {
            namespace: self.namespace,
            dataVersion: plan.dataVersion,
            needUpdate: plan.needUpdate,
            toDownload: plan.needUpdate ? 1 : 0,
            groups: plan.groups,
            releaseOnly: true,
          });
          return plan;
        });
      });
    }).catch(function (err) {
      if (!isCancelled(err)) console.warn('[ContentUpdate] 检查更新失败', err);
      throw err;
    });
  };

  ContentUpdate.prototype.check = function (opts) {
    opts = opts || {};
    var self = this;
    var shouldAbort = opts.shouldAbort || function () { return false; };
    var isAuto = !!opts.auto;

    if (isAuto) {
      if (!this.networkAllowed()) {
        return Promise.resolve({ skipped: true, reason: 'network-disabled' });
      }
      if (opts.throttle !== false) {
        return this._readState().then(function (st) {
          if (st && st.lastAutoCheck && Date.now() - st.lastAutoCheck < self.throttleMs) {
            return { skipped: true, reason: 'throttled' };
          }
          return self._runCheck(opts, shouldAbort, isAuto);
        });
      }
    }
    return this._runCheck(opts, shouldAbort, isAuto);
  };

  ContentUpdate.prototype._runCheck = function (opts, shouldAbort, isAuto) {
    var self = this;
    if (this._checkPromise) return this._checkPromise;
    if (opts.releaseOnly) {
      this._checkPromise = this._runReleaseOnlyCheck(opts, shouldAbort, isAuto).then(function (plan) {
        self._checkPromise = null;
        return plan;
      }, function (err) {
        self._checkPromise = null;
        throw err;
      });
      return this._checkPromise;
    }
    // 分片清单路径按设计相对内容目录（release.json 所在目录）解析，
    // 例如 content/release.json + manifests/songs.json → content/manifests/songs.json。
    var shardDir = String(this.releasePath || '').replace(/^\/+/, '').replace(/\/[^/]*$/, '');
    var work = this._fetchReleaseAndManifest(shouldAbort, opts.contentSchema).then(function (pack) {
      var manifest = pack.manifest;
      var shardItems = [];
      var chain = Promise.resolve();
      (manifest.shards || []).forEach(function (shardDesc) {
        chain = chain.then(function () {
          var shardFile = String(shardDesc.file || '').replace(/^\/+/, '');
          if (shardDir && shardFile.indexOf(shardDir + '/') !== 0) {
            shardFile = shardDir + '/' + shardFile;
          }
          return self._fetchVerified(pack, shardFile, shardDesc, { shouldAbort: shouldAbort })
            .then(function (res) {
              var shard = JSON.parse(bytesToText(res.bytes));
              if (!shard || shard.schema !== 1 || !Array.isArray(shard.items)) {
                throw new Error('内容分片清单格式无效: ' + shardDesc.file);
              }
              shard.items.forEach(function (item) {
                shardItems.push({
                  group: shardDesc.group,
                  id: item.id || item.file,
                  path: item.file || item.id,
                  sha256: item.sha256 || '',
                  size: item.size || 0,
                });
              });
            });
        });
      });
      return chain.then(function () {
        return self._readState().then(function (state) {
          var toDownload = [];
          var upToDate = 0;
          var totalBytes = 0;
          var metaChain = Promise.resolve();
          shardItems.forEach(function (item) {
            metaChain = metaChain.then(function () {
              return self.storage.getMeta('item:' + item.path).then(function (meta) {
                if (meta && meta.sha256 === item.sha256 && meta.size === item.size) {
                  upToDate++;
                } else {
                  toDownload.push(item);
                  totalBytes += item.size || 0;
                }
              });
            });
          });
          return metaChain.then(function () {
            var groups = {};
            shardItems.forEach(function (item) { groups[item.group] = (groups[item.group] || 0) + 1; });
            var plan = {
              namespace: self.namespace,
              dataVersion: manifest.dataVersion,
              release: pack.release,
              manifest: manifest,
              base: pack.base,
              bases: pack.bases,
              items: shardItems,
              toDownload: toDownload,
              upToDate: upToDate,
              needUpdate: toDownload.length > 0,
              totalBytes: totalBytes,
              groups: groups,
              previousVersion: (state && (state.appliedVersion || state.checkedVersion)) || '',
            };
            var patch = {
              checkedVersion: manifest.dataVersion,
              checkedAt: Date.now(),
              appliedVersion: (state && state.appliedVersion) || self.currentDataVersion || '',
            };
            if (isAuto) patch.lastAutoCheck = Date.now();
            return self._writeState(patch).then(function () {
              dispatch('cu:checked', {
                namespace: self.namespace,
                dataVersion: plan.dataVersion,
                needUpdate: plan.needUpdate,
                toDownload: plan.toDownload.length,
                groups: plan.groups,
              });
              return plan;
            });
          });
        });
      });
    }).catch(function (err) {
      if (!isCancelled(err)) console.warn('[ContentUpdate] 检查更新失败', err);
      throw err;
    });
    this._checkPromise = work.then(function (plan) {
      self._checkPromise = null;
      return plan;
    }, function (err) {
      self._checkPromise = null;
      throw err;
    });
    return this._checkPromise;
  };

  ContentUpdate.prototype.apply = function (plan, opts) {
    opts = opts || {};
    var self = this;
    if (!plan || (!plan.toDownload && !plan.items)) {
      return Promise.resolve({ success: 0, failed: 0, errors: [], skipped: true });
    }
    var tasks = (plan.toDownload || []).slice();
    if (opts.groups && opts.groups.length) {
      var wanted = {};
      opts.groups.forEach(function (g) { wanted[g] = true; });
      tasks = tasks.filter(function (t) { return wanted[t.group]; });
    }
    if (!tasks.length) {
      return Promise.resolve({ success: 0, failed: 0, errors: [], skipped: true });
    }
    if (this._applyActive) {
      if (this._applyPromise) {
        return this._applyPromise.then(function () {
          return self.apply(plan, opts);
        }, function () {
          return self.apply(plan, opts);
        });
      }
      var busyErr = new Error('已有内容更新任务正在进行');
      busyErr.code = 'BUSY';
      return Promise.reject(busyErr);
    }

    var targetVersion = plan.dataVersion
      || (plan.release && plan.release.dataVersion)
      || (plan.manifest && plan.manifest.dataVersion) || '';
    var prevVersion = this.storage.version || 'seed';
    if (targetVersion && typeof this.storage.useVersion === 'function') {
      // 数据必须先写入目标版本桶，全部条目成功后才提交状态指针；失败时还原读指针
      this.storage.useVersion(targetVersion);
    }

    // 分组整包通道（manifest.packs）：仅当整包比该组逐文件总字节更小时才启用
    var packByGroup = {};
    var groupBytes = {};
    tasks.forEach(function (t) {
      groupBytes[t.group] = (groupBytes[t.group] || 0) + (t.size || 0);
    });
    var packList = (plan.manifest && Array.isArray(plan.manifest.packs) && plan.manifest.packs)
      || (Array.isArray(plan.packs) && plan.packs) || [];
    var shardDir = String(this.releasePath || '').replace(/^\/+/, '').replace(/\/[^/]*$/, '');
    packList.forEach(function (p) {
      if (!p || !p.group || !p.file) return;
      var total = groupBytes[p.group] || 0;
      if (!total || !(p.size || 0) || p.size >= total) return;
      packByGroup[p.group] = p;
    });

    this._applyActive = true;
    var myToken = ++this._applyToken;
    var total = tasks.length;
    var success = 0;
    var failed = 0;
    var errors = [];
    var cancelled = false;
    var abort = function () {
      return myToken !== self._applyToken || (opts.shouldAbort && opts.shouldAbort());
    };

    var packLoading = {};
    function loadPack(packDesc) {
      var key = String(packDesc.file);
      if (packLoading[key]) return packLoading[key];
      var packRel = key.replace(/^\/+/, '');
      if (shardDir && packRel.indexOf(shardDir + '/') !== 0) {
        packRel = shardDir + '/' + packRel;
      }
      var packSuffix = plan.release && plan.release.dataVersion
        ? ('?v=' + encodeURIComponent(plan.release.dataVersion)) : ('?t=' + Date.now());
      var packUrls = (plan.bases || [plan.base || './']).map(function (b) {
        return joinUrl(b, packRel) + packSuffix;
      });
      var promise = self._fetchBytes(packUrls, null, abort).then(function (bytes) {
        if (self.verify && packDesc.size && bytes.length !== packDesc.size) {
          throw new Error('整包大小校验失败: ' + packDesc.file);
        }
        return sha256Hex(bytes).then(function (sha) {
          if (self.verify && packDesc.sha256 && sha !== packDesc.sha256) {
            throw new Error('整包 SHA-256 校验失败: ' + packDesc.file);
          }
          return ensureContentJSZip().then(function (JSZip) {
            return JSZip.loadAsync(bytes);
          });
        });
      });
      packLoading[key] = promise;
      return promise;
    }

    function getTaskBytes(task) {
      var packDesc = packByGroup[task.group];
      if (!packDesc) return Promise.resolve(null);
      return loadPack(packDesc).then(function (zip) {
        var entry = zip && zip.file ? zip.file(task.path) : null;
        if (!entry || typeof entry.async !== 'function') {
          throw new Error('整包缺少条目: ' + task.path);
        }
        return entry.async('uint8array');
      }).then(function (bytes) {
        return toBytes(bytes);
      }).catch(function (err) {
        if (isCancelled(err)) throw err;
        console.warn('[ContentUpdate] 整包通道失败，回退逐文件下载: ' + packDesc.file, err);
        return null;
      });
    }

    function storeTaskBytes(task, bytes, index) {
      if (self.verify && task.size && bytes.length !== task.size) {
        throw new Error('大小校验失败: ' + task.path);
      }
      return sha256Hex(bytes).then(function (sha) {
        if (self.verify && task.sha256 && sha !== task.sha256) {
          throw new Error('SHA-256 校验失败: ' + task.path);
        }
        var meta = {
          sha256: task.sha256 || sha,
          size: bytes.length,
          group: task.group,
          dataVersion: plan.dataVersion,
          updatedAt: Date.now(),
        };
        return self.storage.putAsset(task.path, bytes, meta).then(function () {
          return self.storage.setMeta('item:' + task.path, meta);
        }).then(function () {
          if (self.onAssetStored) {
            try { self.onAssetStored(task, bytes, meta); } catch (e) {}
          }
        });
      });
    }

    function updateOne(task, index) {
      if (abort()) {
        var cErr = new Error('更新已取消'); cErr.code = ERR_CANCELLED; return Promise.reject(cErr);
      }
      if (!isSafeRelPath(task.path)) {
        return Promise.reject(new Error('非法内容路径: ' + task.path));
      }
      return self.storage.getMeta('item:' + task.path).then(function (existing) {
        if (existing && existing.sha256 === task.sha256 && existing.size === task.size) {
          return { skipped: true };
        }
        return getTaskBytes(task).then(function (packBytes) {
          if (packBytes) return packBytes;
          var suffix = plan.release && plan.release.dataVersion
            ? ('?v=' + encodeURIComponent(plan.release.dataVersion)) : ('?t=' + Date.now());
          var urls = (plan.bases || [plan.base || './']).map(function (b) {
            return joinUrl(b, task.path) + suffix;
          });
          return self._fetchBytes(urls, function (received, totalBytes) {
            if (opts.onProgress) {
              opts.onProgress({
                phase: 'download', namespace: self.namespace,
                index: index, total: total, id: task.id, path: task.path,
                received: received, bytesTotal: totalBytes,
                percent: totalBytes > 0 ? Math.floor(received / totalBytes * 100) : 0,
              });
            }
          }, abort);
        }).then(function (bytes) {
          return storeTaskBytes(task, bytes, index);
        });
      });
    }

    var maxConcurrent = Math.max(1, Math.min(6, opts.concurrency || 3));
    var cursor = 0;
    function worker() {
      if (cancelled || abort()) { cancelled = true; return Promise.resolve(); }
      if (cursor >= total) return Promise.resolve();
      var idx = cursor++;
      var task = tasks[idx];
      return updateOne(task, idx).then(function () {
        success++;
        if (opts.onProgress) {
          opts.onProgress({
            phase: 'done', namespace: self.namespace, index: idx, total: total,
            id: task.id, path: task.path, percent: 100,
          });
        }
      }).catch(function (err) {
        if (isCancelled(err)) { cancelled = true; return; }
        failed++;
        errors.push({ id: task.id, path: task.path, error: (err && err.message) || String(err) });
        console.warn('[ContentUpdate] 更新失败: ' + task.path, err);
        if (opts.onProgress) {
          opts.onProgress({
            phase: 'error', namespace: self.namespace, index: idx, total: total,
            id: task.id, path: task.path, error: errors[errors.length - 1].error,
          });
        }
      }).then(function () { return worker(); });
    }
    var workers = [];
    for (var w = 0; w < Math.min(maxConcurrent, total); w++) workers.push(worker());

    var runPromise = Promise.all(workers).then(function () {
      self._applyActive = false;
      var result = { success: success, failed: failed, errors: errors, cancelled: cancelled };
      var allOk = !cancelled && failed === 0 && errors.length === 0;
      if (allOk) {
        var appliedVersion = targetVersion || plan.dataVersion;
        if (typeof self.storage.useVersion === 'function') {
          // 内容数据写入目标版本桶，提交指针在全部条目成功后
          self.storage.useVersion(appliedVersion);
          self.currentDataVersion = appliedVersion;
        }
        self._readyPromise = Promise.resolve(appliedVersion || 'seed');
        return self.storage.setMeta('manifest', plan.manifest).then(function () {
          return self.storage.setMeta('index', {
            dataVersion: appliedVersion,
            groups: plan.groups || {},
            updatedAt: Date.now(),
          });
        }).then(function () {
          return self._writeState({
            appliedVersion: appliedVersion,
            appliedAt: Date.now(),
            checkedVersion: appliedVersion,
          });
        }).then(function () {
          // 成功提交后清理更旧的内容桶（失败不影响本次更新结果）
          try { self.cleanup().catch(function () {}); } catch (e) {}
          dispatch('cu:updated', {
            namespace: self.namespace,
            dataVersion: appliedVersion,
            success: success, failed: failed, cancelled: cancelled,
            background: !!opts.background,
          });
          return result;
        });
      }
      if (targetVersion && typeof self.storage.useVersion === 'function') {
        self.storage.useVersion(prevVersion);
      }
      dispatch('cu:updated', {
        namespace: self.namespace, dataVersion: plan.dataVersion,
        success: success, failed: failed, cancelled: cancelled,
        background: !!opts.background,
      });
      if (failed > 0) {
        dispatch('cu:failed', { namespace: self.namespace, failed: failed, errors: errors });
      }
      return result;
    }).catch(function (err) {
      self._applyActive = false;
      if (targetVersion && typeof self.storage.useVersion === 'function') {
        self.storage.useVersion(prevVersion);
      }
      dispatch('cu:failed', { namespace: self.namespace, error: (err && err.message) || String(err) });
      throw err;
    });

    this._applyPromise = runPromise.then(function (result) {
      self._applyPromise = null;
      return result;
    }, function (err) {
      self._applyPromise = null;
      throw err;
    });
    return this._applyPromise;
  };

  // 清理未被引用的内容版本桶：保留当前版本、种子与 opts.keep
  ContentUpdate.prototype.cleanup = function (opts) {
    opts = opts || {};
    var self = this;
    var storage = this.storage;
    if (!storage || typeof storage.listVersions !== 'function' || typeof storage.deleteVersion !== 'function') {
      return Promise.resolve([]);
    }
    var keep = { seed: true };
    var cur = this.currentDataVersion || storage.version || '';
    if (cur) keep[cur] = true;
    (opts.keep || []).forEach(function (v) { if (v) keep[v] = true; });
    return Promise.resolve(storage.listVersions()).then(function (versions) {
      var stale = (versions || []).filter(function (v) { return v && !keep[v]; });
      var removed = [];
      var chain = Promise.resolve();
      stale.forEach(function (v) {
        chain = chain.then(function () {
          return Promise.resolve(storage.deleteVersion(v)).then(function (ok) {
            if (ok) removed.push(v);
          });
        });
      });
      return chain.then(function () { return removed; });
    }).catch(function () { return []; });
  };

  ContentUpdate.prototype.cancel = function () {
    this._applyToken++;
  };

  ContentUpdate.prototype._ensureAsset = function (path) {
    var self = this;
    path = String(path || '').replace(/^\/+/, '');
    return this.ready().then(function () {
      return self.storage.getAsset(path);
    }).then(function (bytes) {
      if (bytes) return bytes;
      if (!self.networkAllowed()) throw new Error('网络未允许，且本地无内容: ' + path);
      var urls = self.baseUrls.map(function (b) { return joinUrl(b, path); });
      return self._fetchBytes(urls).then(function (data) {
        var meta = { size: data.length, updatedAt: Date.now() };
        return sha256Hex(data).then(function (sha) {
          meta.sha256 = sha;
          return self.storage.putAsset(path, data, meta).then(function () {
            return self.storage.setMeta('item:' + path, meta);
          }).then(function () { return data; });
        });
      });
    });
  };

  ContentUpdate.prototype.readText = function (path) {
    return this._ensureAsset(path).then(function (bytes) { return bytesToText(bytes); });
  };

  ContentUpdate.prototype.readJson = function (path) {
    return this.readText(path).then(function (text) { return JSON.parse(text); });
  };

  ContentUpdate.prototype.readBlob = function (path) {
    var self = this;
    return this._ensureAsset(path).then(function (bytes) {
      var type = 'application/octet-stream';
      if (/\.json$/i.test(path)) type = 'application/json';
      try { return new Blob([bytes], { type: type }); }
      catch (e) { return bytes; }
    });
  };

  ContentUpdate.prototype.getStatus = function () {
    var self = this;
    return this.ready().then(function () {
      return Promise.all([
        self._readState(),
        self.storage.getMeta('index'),
      ]);
    }).then(function (res) {
      var state = res[0] || {};
      var index = res[1] || {};
      return {
        namespace: self.namespace,
        dataVersion: state.appliedVersion || index.dataVersion || (self.currentDataVersion || ''),
        checkedVersion: state.checkedVersion || '',
        groups: index.groups || {},
        updatedAt: state.appliedAt || index.updatedAt || 0,
        pending: !!state.checkedVersion && state.checkedVersion !== state.appliedVersion,
      };
    });
  };

  ContentUpdate.prototype.setStorage = function (adapter) {
    this.storage = adapter;
    return this;
  };

  ContentUpdate.prototype.findAssetUrl = function (path) {
    return joinUrl(trimSlash(this.baseUrls[0] || './'), path);
  };

  // ── 供 books 现有 dm-update 引擎复用统一 API 的适配桥 ────────────────
  // legacyApi: { checkForUpdates, applyDataUpdate, getDataUpdateState, cancelDataUpdate }
  function fromLegacyBooks(legacyApi, opts) {
    opts = opts || {};
    var inst = new ContentUpdate({
      namespace: opts.namespace || 'books',
      baseUrls: opts.baseUrls || ['./'],
      releasePath: opts.releasePath || 'zl-data/release.json',
      storage: opts.storage || new CacheStorageAdapter(opts.namespace || 'books'),
    });
    inst.check = function (checkOpts) {
      checkOpts = checkOpts || {};
      if (checkOpts.auto && !inst.networkAllowed()) {
        return Promise.resolve({ skipped: true, reason: 'network-disabled' });
      }
      return legacyApi.checkForUpdates({
        auto: !!checkOpts.auto,
        throttle: checkOpts.throttle,
        shouldAbort: checkOpts.shouldAbort,
      }).then(function (plan) {
        var items = (plan.toDownload || []).map(function (t) {
          return { group: t.series || '', id: t.bookId, path: t.file, sha256: t.sha256, size: t.size };
        });
        plan = Object.assign({}, plan, { toDownload: items, needUpdate: !!plan.needUpdate });
        dispatch('cu:checked', {
          namespace: inst.namespace, dataVersion: plan.dataVersion,
          needUpdate: plan.needUpdate, toDownload: items.length,
        });
        return plan;
      });
    };
    inst.apply = function (plan, applyOpts) {
      applyOpts = applyOpts || {};
      var legacyPlan = Object.assign({}, plan, {
        toDownload: (plan.toDownload || []).map(function (t) {
          return {
            bookId: t.id, series: t.group || t.series || '',
            file: t.path || t.file, sha256: t.sha256, size: t.size,
          };
        }),
      });
      var onProgress = applyOpts.onProgress;
      return legacyApi.applyDataUpdate(legacyPlan, {
        concurrency: applyOpts.concurrency,
        background: applyOpts.background,
        includeLegacy: applyOpts.includeLegacy,
        shouldAbort: applyOpts.shouldAbort,
        onProgress: onProgress ? function (p) {
          onProgress({
            phase: p.phase,
            namespace: inst.namespace,
            index: p.index, total: p.total, id: p.bookId,
            received: p.received, bytesTotal: p.bytesTotal, percent: p.percent,
          });
        } : undefined,
      }).then(function (result) {
        dispatch('cu:updated', {
          namespace: inst.namespace, dataVersion: plan.dataVersion,
          success: result.success, failed: result.failed, cancelled: result.cancelled,
          background: !!applyOpts.background,
        });
        if (result.failed > 0) {
          dispatch('cu:failed', { namespace: inst.namespace, failed: result.failed, errors: result.errors });
        }
        return result;
      });
    };
    inst.cancel = function () { legacyApi.cancelDataUpdate(); };
    inst.getStatus = function () {
      return legacyApi.getDataUpdateState().then(function (st) {
        st = st || {};
        return {
          namespace: inst.namespace,
          dataVersion: st.dataVersion || '',
          checkedVersion: st.dataVersion || '',
          groups: {},
          updatedAt: st.checkedAt || 0,
          pending: false,
        };
      });
    };
    return inst;
  }

  ContentUpdate.createCacheStorageAdapter = function (namespace) {
    return new CacheStorageAdapter(namespace);
  };
  ContentUpdate.sha256Hex = sha256Hex;
  ContentUpdate.version = CU_VERSION;

  if (typeof window !== 'undefined') {
    window.ContentUpdate = ContentUpdate;
    window.ContentUpdate.fromLegacyBooks = fromLegacyBooks;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ContentUpdate;
  }
})();
