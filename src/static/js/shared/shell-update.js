/*
 * shell-update.js — 共用应用壳热更器（四端逐字节同哈希副本）
 *
 * 协议（docs/hot-update-design.md §3.4）：
 *   shell/release.json    schema 1 -> manifest + 全量 pack
 *   shell/manifest.json   schema 1 -> files[{path,sha256,size}]
 *   shell/packs/<ns>-<ver>.zip 全量应用壳 ZIP（根即应用壳根）
 *
 * M0 能力：
 *   - check()：多源取 release→manifest，校验 platforms/minBaseVersion/
 *     requiredCapabilities/contentSchema，与当前 shellVersion 比对
 *   - install(plan) / activate() / rollback() / markBootOk()
 *   - 平台适配器：
 *       Android（Capacitor M0）：JSZip 解压到 Directory.Data/shell/<ver>/，
 *         通过 Plugins.WebView.setServerBasePath + persistServerBasePath 切换
 *       PWA：写入 cu-shell-<ver> Cache Storage 桶 + 指针元数据
 */
(function () {
  'use strict';

  var SU_VERSION = '1.0.0';
  var ERR_CANCELLED = 'CANCELLED';
  var DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
  var LS_CURRENT = 'cu_shell_current';
  var LS_PREVIOUS = 'cu_shell_previous';
  var LS_PENDING = 'cu_shell_pending';
  var LS_LAST_CHECK = 'cu_shell_last_check';
  var LS_ROLLBACK = 'cu_shell_rollback';
  var META_KEY = 'cu-shell-meta';

  function sha256Hex(value) {
    if (typeof window !== 'undefined' && window.ContentUpdate && window.ContentUpdate.sha256Hex) {
      return window.ContentUpdate.sha256Hex(value);
    }
    var bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    var subtle = typeof crypto !== 'undefined' && crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      return subtle.digest('SHA-256', bytes).then(function (buf) {
        var view = new Uint8Array(buf);
        var hex = '';
        for (var i = 0; i < view.length; i++) hex += ('0' + view[i].toString(16)).slice(-2);
        return hex;
      });
    }
    return Promise.resolve('');
  }

  function joinUrl(base, rel) {
    base = String(base || '').replace(/\/+$/, '');
    rel = String(rel || '').replace(/^\/+/, '');
    if (!base || base === '.') return './' + rel;
    return base + '/' + rel;
  }

  function trimSlash(base) { return String(base || '').replace(/\/+$/, '') || '.'; }

  function dispatch(name, detail) {
    try {
      if (typeof document !== 'undefined' && document.dispatchEvent) {
        document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
    } catch (e) {}
  }

  function readLS(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeLS(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  function removeLS(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  // 拒绝越界/绝对路径，防止 ZIP 或清单把文件写到壳目录之外
  function isSafePath(p) {
    if (!p || typeof p !== 'string') return false;
    if (p.charAt(0) === '/' || p.charAt(0) === '\\') return false;
    if (p.indexOf('\\') !== -1) return false;
    var parts = p.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === '.' || parts[i] === '..') return false;
    }
    return true;
  }

  function compareVersion(a, b) {
    var pa = String(a || '0').split('.').map(function (n) { return parseInt(n, 10) || 0; });
    var pb = String(b || '0').split('.').map(function (n) { return parseInt(n, 10) || 0; });
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var x = pa[i] || 0, y = pb[i] || 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  function currentShellVersion() {
    try {
      if (typeof window !== 'undefined' && window.CXBootstrap && window.CXBootstrap.getCurrentShellVersion) {
        var v = window.CXBootstrap.getCurrentShellVersion();
        if (v) return v;
      }
    } catch (e) {}
    var cur = readLS(LS_CURRENT, '');
    if (cur && typeof cur === 'object') return cur.shellVersion || '';
    return cur || '';
  }

  function currentBaseVersion() {
    try {
      if (typeof window !== 'undefined' && window.CXBootstrap && window.CXBootstrap.baseVersion) {
        return window.CXBootstrap.baseVersion;
      }
    } catch (e) {}
    return (readLS(LS_CURRENT, {}) || {}).baseVersion || '1.0.0';
  }

  function currentCapabilities() {
    try {
      if (typeof window !== 'undefined' && window.CXBootstrap && window.CXBootstrap.capabilities) {
        return window.CXBootstrap.capabilities || [];
      }
    } catch (e) {}
    return [];
  }

  // ── Android (Capacitor M0) 适配器 ─────────────────────────────────────
  function AndroidShellAdapter(cap) {
    this.cap = cap;
    this.platform = 'android';
    this.base = (cap.Config && cap.Config.getPlatform && cap.Config.getPlatform()) || 'android';
    this.webRoot = 'shell';
  }

  AndroidShellAdapter.prototype._plugins = function () {
    var cap = this.cap;
    return {
      Filesystem: cap.Plugins && cap.Plugins.Filesystem,
      WebView: cap.Plugins && cap.Plugins.WebView,
    };
  };

  AndroidShellAdapter.prototype.getCurrentDir = function () {
    var cur = readLS(LS_CURRENT, null);
    if (cur && cur.shellVersion && cur.dir) return cur;
    var prev = readLS(LS_PREVIOUS, null);
    if (prev && prev.shellVersion && prev.dir) return prev;
    return null;
  };

  AndroidShellAdapter.prototype.writeFile = function (shellVersion, path, bytes) {
    var plugins = this._plugins();
    if (!plugins.Filesystem) return Promise.reject(new Error('Filesystem 插件不可用'));
    // 递归确保父目录存在
    var parts = path.split('/');
    var dirParts = parts.slice(0, -1);
    var baseDir = 'shell/' + shellVersion;
    var chain = Promise.resolve();
    dirParts.forEach(function (part, idx) {
      var dirPath = dirParts.slice(0, idx + 1).join('/');
      chain = chain.then(function () {
        return plugins.Filesystem.mkdir({
          path: baseDir + '/' + dirPath,
          directory: 'DATA',
          recursive: true,
        }).catch(function () { return null; });
      });
    });
    var base64 = typeof btoa === 'function' ? btoa(bytesToBinary(bytes)) : '';
    return chain.then(function () {
      return plugins.Filesystem.writeFile({
        path: baseDir + '/' + path,
        directory: 'DATA',
        data: base64,
        recursive: true,
      });
    });
  };

  function bytesToBinary(bytes) {
    var chunk = 0x8000;
    var out = '';
    for (var i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return out;
  }

  AndroidShellAdapter.prototype.install = function (plan, opts) {
    var self = this;
    opts = opts || {};
    return new Promise(function (resolve) {
      if (typeof window.JSZip === 'undefined') {
        resolve({ error: 'JSZip 不可用，无法解压应用壳包' });
        return;
      }
      window.JSZip.loadAsync(plan.packBytes).then(function (zip) {
        var entries = [];
        zip.forEach(function (relPath, file) {
          if (file.dir) return;
          entries.push({ path: relPath, file: file });
        });
        for (var b = 0; b < entries.length; b++) {
          if (!isSafePath(entries[b].path)) {
            throw new Error('应用壳 ZIP 包含非法路径: ' + entries[b].path);
          }
        }
        entries.sort(function (a, b) { return a.path < b.path ? -1 : 1; });
        var done = 0;
        var failed = 0;
        var chain = Promise.resolve();
        entries.forEach(function (entry, idx) {
          chain = chain.then(function () {
            if (opts.shouldAbort && opts.shouldAbort()) {
              throw new Error('更新已取消');
            }
            return entry.file.async('uint8array').then(function (bytes) {
              return self.writeFile(plan.shellVersion, entry.path, bytes);
            }).then(function () {
              done++;
              if (opts.onProgress) {
                opts.onProgress({
                  phase: 'extract', shellVersion: plan.shellVersion,
                  done: done, total: entries.length,
                  percent: entries.length ? Math.floor(done / entries.length * 100) : 100,
                });
              }
            }).catch(function (err) {
              failed++;
              if (/取消/.test(String(err && err.message))) throw err;
              console.warn('[ShellUpdate] 写入失败: ' + entry.path, err);
            });
          });
        });
        return chain.then(function () {
          return self._getDirUri(plan.shellVersion).then(function (uri) {
            resolve({ dir: uri, done: done, failed: failed });
          });
        });
      }).catch(function (err) {
        resolve({ error: (err && err.message) || String(err) });
      });
    });
  };

  AndroidShellAdapter.prototype._getDirUri = function (shellVersion) {
    var plugins = this._plugins();
    if (!plugins.Filesystem) return Promise.resolve('shell/' + shellVersion);
    return plugins.Filesystem.getUri({
      path: 'shell/' + shellVersion,
      directory: 'DATA',
    }).then(function (res) {
      return String((res && res.uri) || '').replace(/^file:\/\//, '');
    }).catch(function () { return 'shell/' + shellVersion; });
  };

  AndroidShellAdapter.prototype.activate = function (shellVersion, opts) {
    var self = this;
    return this._getDirUri(shellVersion).then(function (absDir) {
      var plugins = self._plugins();
      if (plugins.WebView && typeof plugins.WebView.setServerBasePath === 'function') {
        return Promise.resolve(plugins.WebView.setServerBasePath({ path: absDir }))
          .then(function () {
            if ((!opts || opts.persist !== false) && plugins.WebView.persistServerBasePath) {
              return Promise.resolve(plugins.WebView.persistServerBasePath());
            }
          })
          .then(function () {
            if (opts && opts.reload !== false && typeof plugins.WebView.reload === 'function') {
              return Promise.resolve(plugins.WebView.reload());
            }
            if (opts && opts.reload !== false && typeof window !== 'undefined' && window.location) {
              window.location.reload();
            }
          });
      }
      // 无原生 WebView 插件时，记录指针交给下一次启动
      return undefined;
    });
  };

  AndroidShellAdapter.prototype.activateSeed = function (shellVersion, opts) {
    var self = this;
    return this._getDirUri(shellVersion).then(function (absDir) {
      var plugins = self._plugins();
      if (plugins.WebView && typeof plugins.WebView.setServerBasePath === 'function') {
        return Promise.resolve(plugins.WebView.setServerBasePath({ path: absDir }))
          .then(function () {
            if ((!opts || opts.persist !== false) && plugins.WebView.persistServerBasePath) {
              return Promise.resolve(plugins.WebView.persistServerBasePath());
            }
          });
      }
      return undefined;
    });
  };

  AndroidShellAdapter.prototype.rollback = function (opts) {
    var plugins = this._plugins();
    if (plugins.WebView) {
      var chain = Promise.resolve();
      if (typeof plugins.WebView.setServerAssetPath === 'function') {
        chain = chain.then(function () {
          return Promise.resolve(plugins.WebView.setServerAssetPath({ path: 'public' }));
        });
      }
      if ((!opts || opts.persist !== false) && typeof plugins.WebView.persistServerBasePath === 'function') {
        chain = chain.then(function () {
          return Promise.resolve(plugins.WebView.persistServerBasePath());
        });
      }
      if ((!opts || (opts.reload !== false && opts.noReload !== true)) &&
          typeof plugins.WebView.reload === 'function') {
        chain = chain.then(function () {
          return Promise.resolve(plugins.WebView.reload());
        });
      }
      return chain;
    }
    return Promise.resolve();
  };

  // 清理旧壳目录：保留 keep 中的版本，其余目录递归删除
  AndroidShellAdapter.prototype.cleanup = function (keep) {
    var plugins = this._plugins();
    if (!plugins.Filesystem || typeof plugins.Filesystem.readdir !== 'function') {
      return Promise.resolve([]);
    }
    var keepMap = {};
    (keep || []).forEach(function (v) { if (v) keepMap[v] = true; });
    return Promise.resolve(plugins.Filesystem.readdir({
      path: 'shell', directory: 'DATA',
    })).then(function (res) {
      var entries = (res && res.files) || [];
      var chain = Promise.resolve();
      var removed = [];
      entries.forEach(function (entry) {
        var name = entry && entry.name;
        if (!name || keepMap[name]) return;
        if (typeof plugins.Filesystem.rmdir !== 'function') return;
        chain = chain.then(function () {
          return plugins.Filesystem.rmdir({
            path: 'shell/' + name, directory: 'DATA', recursive: true,
          }).then(function () { removed.push(name); });
        }).catch(function () {});
      });
      return chain.then(function () { return removed; });
    }).catch(function () { return []; });
  };

  // ── Android 原生 Shell 插件适配器（M1）────────────────────────────────
  function hasShellPlugin(cap) {
    try {
      var plugin = cap && cap.Plugins && cap.Plugins.Shell;
      return !!(plugin && typeof plugin.stageShell === 'function');
    } catch (e) { return false; }
  }

  function NativeShellAdapter(cap) {
    this.cap = cap;
    this.platform = 'android';
    this.webRoot = 'shell';
    this.namespace = '';
  }

  NativeShellAdapter.prototype._shell = function () {
    return this.cap && this.cap.Plugins && this.cap.Plugins.Shell;
  };

  NativeShellAdapter.prototype._getDirUri = function (shellVersion) {
    var cap = this.cap;
    var fs = cap && cap.Plugins && cap.Plugins.Filesystem;
    if (!fs || typeof fs.getUri !== 'function') return Promise.resolve('');
    return Promise.resolve(fs.getUri({ path: 'shell/' + shellVersion, directory: 'DATA' }))
      .then(function (res) { return String((res && res.uri) || '').replace(/^file:\/\//, ''); })
      .catch(function () { return ''; });
  };

  NativeShellAdapter.prototype.getCurrentDir = function () {
    var plugin = this._shell();
    if (!plugin || typeof plugin.getShellState !== 'function') {
      return Promise.resolve(readLS(LS_CURRENT, null));
    }
    return Promise.resolve(plugin.getShellState()).then(function (st) {
      if (st && st.currentPath) {
        return { shellVersion: st.currentVersion || '', dir: st.currentPath };
      }
      return null;
    }).catch(function () { return readLS(LS_CURRENT, null); });
  };

  NativeShellAdapter.prototype.install = function (plan, opts) {
    opts = opts || {};
    var plugin = this._shell();
    if (!plugin || typeof plugin.stageShell !== 'function') {
      return Promise.resolve({ error: 'Shell 原生插件不可用' });
    }
    var pack = plan.pack || (plan.release && plan.release.pack);
    if (!pack || !pack.file) return Promise.resolve({ error: '发布清单缺少全量包 pack' });
    var bases = plan.bases || (plan.base ? [plan.base] : ['']);
    var urls = [];
    var seen = {};
    bases.forEach(function (b) {
      var u = joinUrl(b, pack.file) + '?v=' + encodeURIComponent(plan.shellVersion);
      if (!seen[u]) { seen[u] = true; urls.push(u); }
    });
    return Promise.resolve(plugin.stageShell({
      shellVersion: plan.shellVersion,
      urls: urls,
      manifest: plan.manifest,
      pack: pack,
      namespace: this.namespace || (plan.manifest && plan.manifest.namespace) || '',
      force: !!opts.force,
    })).then(function (res) {
      return { dir: (res && res.dir) || '', done: (res && res.files) || 0, failed: 0 };
    }).catch(function (err) {
      return { error: (err && err.message) || String(err) };
    });
  };

  NativeShellAdapter.prototype.activate = function (shellVersion, opts) {
    var plugin = this._shell();
    if (!plugin || typeof plugin.activateShell !== 'function') {
      return Promise.reject(new Error('Shell 原生插件不可用'));
    }
    return Promise.resolve(plugin.activateShell({
      shellVersion: shellVersion,
      persist: !opts || opts.persist !== false,
      reload: !opts || opts.reload !== false,
    })).then(function (res) { return res || {}; });
  };

  NativeShellAdapter.prototype.rollback = function (opts) {
    var plugin = this._shell();
    if (!plugin || typeof plugin.rollbackShell !== 'function') return Promise.resolve();
    return Promise.resolve(plugin.rollbackShell({
      reload: !opts || (opts.reload !== false && opts.noReload !== true),
    }));
  };

  NativeShellAdapter.prototype.markBootOk = function () {
    var plugin = this._shell();
    if (!plugin || typeof plugin.markBootOk !== 'function') return Promise.resolve(true);
    return Promise.resolve(plugin.markBootOk()).then(function () { return true; }).catch(function () { return true; });
  };

  NativeShellAdapter.prototype.cleanup = function (keep) {
    var plugin = this._shell();
    if (!plugin || typeof plugin.cleanupShells !== 'function') return Promise.resolve([]);
    return Promise.resolve(plugin.cleanupShells({ keep: keep || [] })).then(function (res) {
      return (res && res.removed) || [];
    }).catch(function () { return []; });
  };

  // ── PWA 适配器（Cache Storage cu-shell-<ver>）─────────────────────────
  function WebShellAdapter() {
    this.platform = 'web';
  }

  WebShellAdapter.prototype._bucket = function (shellVersion) {
    return 'cu-shell-' + shellVersion;
  };

  WebShellAdapter.prototype._meta = function () {
    return readLS(META_KEY, null);
  };

  WebShellAdapter.prototype.getCurrentDir = function () {
    var cur = readLS(LS_CURRENT, null);
    if (cur && cur.shellVersion) return cur;
    var prev = readLS(LS_PREVIOUS, null);
    if (prev && prev.shellVersion) return prev;
    return null;
  };

  WebShellAdapter.prototype._open = function (shellVersion) {
    return caches.open(this._bucket(shellVersion));
  };

  WebShellAdapter.prototype._key = function (path) {
    return 'https://shell.local/' + String(path || '').replace(/^\/+/, '');
  };

  WebShellAdapter.prototype.install = function (plan, opts) {
    var self = this;
    opts = opts || {};
    return new Promise(function (resolve) {
      var bucket = self._bucket(plan.shellVersion);
      self._open(plan.shellVersion).then(function (cache) {
        var entries = plan.files.slice().sort(function (a, b) {
          return a.path < b.path ? -1 : 1;
        });
        for (var b = 0; b < entries.length; b++) {
          if (!isSafePath(entries[b].path)) {
            throw new Error('壳清单包含非法路径: ' + entries[b].path);
          }
        }
        var done = 0;
        var failed = 0;
        var chain = Promise.resolve();
        entries.forEach(function (entry, idx) {
          chain = chain.then(function () {
            if (opts.shouldAbort && opts.shouldAbort()) throw new Error('更新已取消');
            // 全量包已解压到内存 ZIP 时直接用条目数据；否则按文件哈希现取
            var getBytes = function () {
              if (plan._zipEntries && plan._zipEntries[entry.path]) {
                return Promise.resolve(plan._zipEntries[entry.path]);
              }
              var suffix = '?v=' + encodeURIComponent(plan.shellVersion);
              var urls = (plan.bases || ['.']).map(function (b) {
                return joinUrl(b, entry.path) + suffix;
              });
              return self._fetchFirst(urls, opts.shouldAbort);
            };
            return getBytes().then(function (bytes) {
              if (entry.size && bytes.length !== entry.size) {
                throw new Error('大小校验失败: ' + entry.path);
              }
              return sha256Hex(bytes).then(function (sha) {
                if (sha && entry.sha256 && sha !== entry.sha256) {
                  throw new Error('SHA-256 校验失败: ' + entry.path);
                }
                return cache.put(self._key(entry.path), new Response(bytes, {
                  headers: { 'Content-Type': 'application/octet-stream', 'X-Cu-Sha256': entry.sha256 || sha || '' },
                }));
              });
            }).then(function () {
              done++;
              if (opts.onProgress) {
                opts.onProgress({
                  phase: 'install', shellVersion: plan.shellVersion,
                  done: done, total: entries.length,
                  percent: entries.length ? Math.floor(done / entries.length * 100) : 100,
                });
              }
            }).catch(function (err) {
              if (/取消/.test(String(err && err.message))) throw err;
              failed++;
              console.warn('[ShellUpdate] 写入壳桶失败: ' + entry.path, err);
            });
          });
        });
        return chain.then(function () {
          // 写入完成标记与元数据
          return cache.put(self._key('shell-meta.json'), new Response(JSON.stringify({
            schema: 1, shellVersion: plan.shellVersion, namespace: plan.namespace,
            installedAt: Date.now(),
          }), { headers: { 'Content-Type': 'application/json' } })).then(function () {
            return self._writeMeta(plan.shellVersion, { setCurrent: false });
          }).then(function () {
            resolve({ dir: bucket, done: done, failed: failed });
          });
        });
      }).catch(function (err) {
        resolve({ error: (err && err.message) || String(err) });
      });
    });
  };

  WebShellAdapter.prototype._fetchFirst = function (urls, shouldAbort) {
    var lastErr = null;
    function tryNext(i) {
      if (i >= urls.length) return Promise.reject(lastErr || new Error('没有可用的下载地址'));
      return fetch(urls[i], { cache: 'no-cache' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      }).then(function (buf) { return new Uint8Array(buf); }).catch(function (err) {
        lastErr = err;
        return tryNext(i + 1);
      });
    }
    return tryNext(0);
  };

  WebShellAdapter.prototype._writeCacheMeta = function (shellVersion) {
    if (typeof caches === 'undefined') return Promise.resolve();
    var payload = {
      schema: 1,
      current: shellVersion,
      bucket: this._bucket(shellVersion),
      updatedAt: Date.now(),
    };
    return caches.open('cu-shell-meta').then(function (cache) {
      return cache.put('https://shell.local/__active__', new Response(JSON.stringify(payload), {
        headers: { 'Content-Type': 'application/json' },
      }));
    }).catch(function () {});
  };

  WebShellAdapter.prototype._writeMeta = function (shellVersion, opts) {
    opts = opts || {};
    var meta = this._meta() || {};
    if (opts.setCurrent === false) {
      // 暂存完成但尚未激活：只记录已安装版本，不改当前指针
      meta.installed = shellVersion;
    } else {
      meta.current = shellVersion;
      meta.bucket = this._bucket(shellVersion);
    }
    meta.updatedAt = Date.now();
    meta.pending = meta.pending || null;
    writeLS(META_KEY, meta);
    return Promise.resolve(meta);
  };

  WebShellAdapter.prototype.activate = function (shellVersion, opts) {
    opts = opts || {};
    var self = this;
    var meta = this._meta() || {};
    if (meta.current && meta.current !== shellVersion) {
      meta.previous = meta.current;
    }
    meta.current = shellVersion;
    meta.bucket = this._bucket(shellVersion);
    meta.updatedAt = Date.now();
    writeLS(META_KEY, meta);
    return this._writeCacheMeta(shellVersion).then(function () {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.controller) {
        try {
          navigator.serviceWorker.controller.postMessage({ type: 'cu-shell-activate', shellVersion: shellVersion });
        } catch (e) {}
      }
      return meta;
    });
  };

  WebShellAdapter.prototype.rollback = function () {
    var meta = this._meta() || {};
    if (meta.previous) {
      meta.current = meta.previous;
      meta.bucket = this._bucket(meta.previous);
      delete meta.previous;
      meta.updatedAt = Date.now();
      writeLS(META_KEY, meta);
      return this._writeCacheMeta(meta.current).then(function () { return meta; });
    }
    return Promise.resolve(meta);
  };

  WebShellAdapter.prototype.cleanup = function (keep) {
    if (typeof caches === 'undefined' || typeof caches.keys !== 'function' ||
        typeof caches.delete !== 'function') {
      return Promise.resolve([]);
    }
    var keepMap = {};
    (keep || []).forEach(function (v) { if (v) keepMap['cu-shell-' + v] = true; });
    return caches.keys().then(function (keys) {
      var stale = keys.filter(function (k) {
        return k.indexOf('cu-shell-') === 0 && k !== 'cu-shell-meta' && !keepMap[k];
      });
      var chain = Promise.resolve();
      var removed = [];
      stale.forEach(function (k) {
        chain = chain.then(function () {
          return caches.delete(k).then(function (ok) {
            if (ok) removed.push(k.slice('cu-shell-'.length));
          });
        });
      });
      return chain.then(function () { return removed; });
    }).catch(function () { return []; });
  };

  // ── 引擎本体 ───────────────────────────────────────────────────────────
  function ShellUpdate(options) {
    options = options || {};
    this.namespace = options.namespace || 'app';
    this.baseUrls = (options.baseUrls && options.baseUrls.length) ? options.baseUrls.slice() : ['./'];
    this.releasePath = options.releasePath || 'shell/release.json';
    this.throttleMs = options.throttleMs || DEFAULT_INTERVAL_MS;
    this.verify = options.verify !== false;
    this.platform = options.platform || ((typeof window !== 'undefined' && window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) ? 'android' : 'web');
    this.adapter = options.adapter || (this.platform === 'android'
      ? (hasShellPlugin(window.Capacitor)
          ? new NativeShellAdapter(window.Capacitor)
          : new AndroidShellAdapter(window.Capacitor))
      : new WebShellAdapter());
    if (this.adapter && !this.adapter.namespace) this.adapter.namespace = this.namespace;
    this.whiteList = null;
    this._checkPromise = null;
    this._applyActive = false;
    this._applyPromise = null;
    this._applyToken = 0;
    this.networkAllowed = typeof options.networkAllowed === 'function'
      ? options.networkAllowed
      : function () {
          if (typeof window !== 'undefined' && window.BK && typeof window.BK.shouldAllowNetworkRequest === 'function') {
            return !!window.BK.shouldAllowNetworkRequest();
          }
          return true;
        };
  }

  ShellUpdate.prototype._fetchBytes = function (urls, onProgress, shouldAbort) {
    var list = Array.isArray(urls) ? urls.slice() : [urls];
    var lastErr = null;
    function tryNext(i) {
      if (i >= list.length) return Promise.reject(lastErr || new Error('没有可用的下载地址'));
      if (shouldAbort && shouldAbort()) {
        var cErr = new Error('更新已取消'); cErr.code = ERR_CANCELLED; return Promise.reject(cErr);
      }
      return fetch(list[i], { cache: 'no-cache' }).then(function (r) {
        if (!r.ok) {
          var httpErr = new Error('HTTP ' + r.status + ': ' + list[i]);
          httpErr.status = r.status;
          throw httpErr;
        }
        var total = parseInt(r.headers && r.headers.get && r.headers.get('Content-Length') || '0', 10) || 0;
        if (!r.body || typeof r.body.getReader !== 'function') {
          return r.arrayBuffer().then(function (buf) {
            var bytes = new Uint8Array(buf);
            if (onProgress) onProgress(bytes.length, total || bytes.length);
            return bytes;
          });
        }
        var reader = r.body.getReader();
        var chunks = [];
        var received = 0;
        function pump() {
          return reader.read().then(function (res) {
            if (shouldAbort && shouldAbort()) {
              try { reader.cancel(); } catch (e) {}
              var ce = new Error('更新已取消'); ce.code = ERR_CANCELLED; throw ce;
            }
            if (res.done) {
              var all = new Uint8Array(received);
              var pos = 0;
              for (var j = 0; j < chunks.length; j++) { all.set(chunks[j], pos); pos += chunks[j].length; }
              return all;
            }
            received += res.value.length;
            if (onProgress) onProgress(received, total);
            chunks.push(res.value);
            return pump();
          });
        }
        return pump();
      }).catch(function (err) {
        if (err && err.code === ERR_CANCELLED) throw err;
        lastErr = err;
        return tryNext(i + 1);
      });
    }
    return tryNext(0);
  };

  ShellUpdate.prototype._join = function (base, rel) { return joinUrl(base, rel); };

  ShellUpdate.prototype._validateGate = function (release) {
    var platforms = release.platforms || [];
    if (platforms.length && platforms.indexOf(this.platform) === -1) {
      return { ok: false, reason: '当前平台不在壳支持列表' };
    }
    var baseVersion = currentBaseVersion();
    if (release.minBaseVersion && compareVersion(baseVersion, release.minBaseVersion) < 0) {
      return { ok: false, reason: '需要更新 App 基础包（minBaseVersion=' + release.minBaseVersion + '）' };
    }
    var caps = currentCapabilities();
    var required = release.requiredCapabilities || [];
    for (var i = 0; i < required.length; i++) {
      if (caps.indexOf(required[i]) === -1) {
        return { ok: false, reason: '缺少能力 ' + required[i] + '，需要更新 App 基础包' };
      }
    }
    return { ok: true };
  };

  // 部分端（sg）业务页未全局引入 JSZip，壳安装前按需加载
  function ensureJSZip() {
    if (typeof window === 'undefined') return Promise.resolve(false);
    if (window.JSZip) return Promise.resolve(true);
    if (typeof document === 'undefined') return Promise.resolve(false);
    return new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = './vendor/jszip.min.js';
      s.async = true;
      s.onload = function () { resolve(!!window.JSZip); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
  }

  ShellUpdate.prototype._fetchRelease = function (shouldAbort, contentSchema) {
    var self = this;
    var candidates = this.baseUrls.map(trimSlash);
    var lastErr = null;
    var sawRelease = false;
    var allNotFound = true;
    function tryCandidate(idx) {
      if (idx >= candidates.length) {
        if (!sawRelease && allNotFound) {
          var unavailable = new Error('未找到壳清单 ' + self.releasePath);
          unavailable.code = 'RELEASE_UNAVAILABLE';
          return Promise.reject(unavailable);
        }
        return Promise.reject(lastErr || new Error('无法获取壳清单'));
      }
      var base = candidates[idx];
      return self._fetchBytes([joinUrl(base, self.releasePath)], null, shouldAbort).then(function (bytes) {
        sawRelease = true;
        var text = (typeof TextDecoder !== 'undefined') ? new TextDecoder('utf-8').decode(bytes) : '';
        var release = JSON.parse(text);
        if (!release || release.schema !== 1 || !release.shellVersion || !release.manifest || !release.manifest.file || !release.manifest.sha256) {
          throw new Error('shell/release.json 格式无效');
        }
        var gate = self._validateGate(release);
        if (!gate.ok) {
          var gateErr = new Error(gate.reason);
          gateErr.code = 'BASE_UPDATE_REQUIRED';
          throw gateErr;
        }
        if (contentSchema && contentSchema.length && release.contentSchema && release.contentSchema.length &&
            !release.contentSchema.some(function (v) { return contentSchema.indexOf(v) !== -1; })) {
          var schemaErr = new Error('壳 contentSchema 与当前内容协议不兼容');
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
        if (err && err.code === ERR_CANCELLED) throw err;
        if (err && (err.code === 'BASE_UPDATE_REQUIRED' || err.code === 'CONTENT_SCHEMA_UNSUPPORTED')) throw err;
        if (!err || (err.status !== 404 && err.status !== 410)) allNotFound = false;
        lastErr = err;
        return tryCandidate(idx + 1);
      });
    }
    return tryCandidate(0);
  };

  ShellUpdate.prototype._fetchReleaseAndManifest = function (shouldAbort, contentSchema) {
    var self = this;
    return this._fetchRelease(shouldAbort, contentSchema).then(function (pack) {
      var release = pack.release;
      var base = pack.base;
      var manifestUrls = [];
      var seen = {};
      function add(u) { if (!seen[u]) { seen[u] = true; manifestUrls.push(u); } }
      add(joinUrl(base, release.manifest.file));
      self.baseUrls.forEach(function (b) { add(joinUrl(trimSlash(b), release.manifest.file)); });
      return self._fetchBytes(manifestUrls, null, shouldAbort).then(function (manifestBytes) {
        if (release.manifest.size && manifestBytes.length !== release.manifest.size) {
          throw new Error('shell/manifest.json 大小校验失败');
        }
        return sha256Hex(manifestBytes).then(function (sha) {
          if (self.verify && sha && sha !== release.manifest.sha256) {
            throw new Error('shell/manifest.json SHA-256 校验失败');
          }
          var manifest = JSON.parse((typeof TextDecoder !== 'undefined') ? new TextDecoder('utf-8').decode(manifestBytes) : '');
          if (!manifest || manifest.schema !== 1 || manifest.shellVersion !== release.shellVersion) {
            throw new Error('shell/manifest.json 与 release.json 不一致');
          }
          return { release: release, manifest: manifest, base: base, bases: pack.bases };
        });
      });
    });
  };

  ShellUpdate.prototype.check = function (opts) {
    opts = opts || {};
    var self = this;
    var shouldAbort = opts.shouldAbort || function () { return false; };
    if (opts.auto) {
      if (!this.networkAllowed()) return Promise.resolve({ skipped: true, reason: 'network-disabled' });
      if (opts.throttle !== false) {
        var last = 0;
        try { last = parseInt(localStorage.getItem(LS_LAST_CHECK) || '0', 10) || 0; } catch (e) {}
        if (last && Date.now() - last < this.throttleMs) {
          return Promise.resolve({ skipped: true, reason: 'throttled' });
        }
      }
    }
    if (this._checkPromise && !opts.force) return this._checkPromise;
    var packPromise = opts.releaseOnly
      ? this._fetchRelease(shouldAbort, opts.contentSchema)
      : this._fetchReleaseAndManifest(shouldAbort, opts.contentSchema);
    var work = packPromise.then(function (pack) {
      var cur = currentShellVersion();
      var needUpdate = !!pack.release.shellVersion && pack.release.shellVersion !== cur;
      var plan = {
        namespace: self.namespace,
        shellVersion: pack.release.shellVersion,
        currentVersion: cur,
        needUpdate: needUpdate,
        baseOk: true,
        reason: needUpdate ? 'different' : 'up-to-date',
        release: pack.release,
        manifest: pack.manifest || null,
        base: pack.base,
        bases: pack.bases,
        files: (pack.manifest && pack.manifest.files) || [],
        pack: pack.release.pack || null,
        releaseOnly: !!opts.releaseOnly,
      };
      try { localStorage.setItem(LS_LAST_CHECK, String(Date.now())); } catch (e) {}
      dispatch('su:checked', {
        namespace: self.namespace, shellVersion: plan.shellVersion,
        currentVersion: cur, needUpdate: needUpdate,
        releaseOnly: plan.releaseOnly,
      });
      return plan;
    }).catch(function (err) {
      if (err && err.code === 'BASE_UPDATE_REQUIRED') {
        return {
          skipped: true, baseOk: false, needUpdate: false,
          reason: err.code, message: err.message,
        };
      }
      console.warn('[ShellUpdate] 检查失败', err);
      throw err;
    });
    if (opts.force) {
      this._checkPromise = work.then(function (plan) {
        self._checkPromise = null;
        return plan;
      }, function (err) {
        self._checkPromise = null;
        throw err;
      });
      return this._checkPromise;
    }
    this._checkPromise = work.then(function (plan) {
      self._checkPromise = null;
      return plan;
    }, function (err) {
      self._checkPromise = null;
      throw err;
    });
    return this._checkPromise;
  };

  ShellUpdate.prototype._downloadPack = function (plan, opts) {
    if (!plan.pack || !plan.pack.file) return Promise.resolve(null);
    opts = opts || {};
    var self = this;
    var suffix = '?v=' + encodeURIComponent(plan.shellVersion);
    var urls = [];
    var seen = {};
    function add(u) { if (!seen[u]) { seen[u] = true; urls.push(u); } }
    add(joinUrl(plan.base, plan.pack.file) + suffix);
    plan.bases.forEach(function (b) { add(joinUrl(b, plan.pack.file) + suffix); });
    return this._fetchBytes(urls, function (received, total) {
      if (opts.onProgress) {
        opts.onProgress({
          phase: 'download', shellVersion: plan.shellVersion,
          received: received, bytesTotal: total,
          percent: total > 0 ? Math.floor(received / total * 100) : 0,
        });
      }
    }, opts.shouldAbort).then(function (bytes) {
      if (plan.pack.size && bytes.length !== plan.pack.size) {
        throw new Error('应用壳包大小校验失败');
      }
      return sha256Hex(bytes).then(function (sha) {
        if (self.verify && sha && sha !== plan.pack.sha256) {
          throw new Error('应用壳包 SHA-256 校验失败');
        }
        return bytes;
      });
    });
  };

  ShellUpdate.prototype._unzipInMemory = function (bytes) {
    return new Promise(function (resolve, reject) {
      if (typeof window.JSZip === 'undefined') {
        resolve(null);
        return;
      }
      window.JSZip.loadAsync(bytes).then(function (zip) {
        var tasks = [];
        var unsafe = null;
        zip.forEach(function (relPath, file) {
          if (file.dir) return;
          if (!isSafePath(relPath)) {
            unsafe = relPath;
            return;
          }
          tasks.push(file.async('uint8array').then(function (data) {
            return { path: relPath, data: data };
          }));
        });
        if (unsafe) {
          reject(new Error('应用壳 ZIP 包含非法路径: ' + unsafe));
          return;
        }
        Promise.all(tasks).then(function (entries) {
          var map = {};
          entries.forEach(function (e) { map[e.path] = e.data; });
          resolve(map);
        }).catch(function () { resolve(null); });
      }).catch(function () { resolve(null); });
    });
  };

  ShellUpdate.prototype.install = function (plan, opts) {
    opts = opts || {};
    var self = this;
    if (!plan || !plan.needUpdate) {
      return Promise.resolve({ skipped: true, reason: 'up-to-date' });
    }
    var badFile = (plan.files || []).filter(function (f) {
      return !isSafePath(f && (f.path || f.file));
    })[0];
    if (badFile) {
      return Promise.reject(new Error('壳清单包含非法路径: ' + (badFile.path || badFile.file)));
    }
    if (this._applyActive) {
      if (this._applyPromise) {
        return this._applyPromise.then(function () {
          return self.install(plan, opts);
        }, function () {
          return self.install(plan, opts);
        });
      }
      var busy = new Error('已有应用壳更新任务正在进行'); busy.code = 'BUSY';
      return Promise.reject(busy);
    }
    this._applyActive = true;
    var myToken = ++this._applyToken;
    var abort = function () {
      return myToken !== self._applyToken || (opts.shouldAbort && opts.shouldAbort());
    };
    function finish(result) {
      self._applyActive = false;
      return result;
    }
    var nativeInstall = !!(this.adapter && this.adapter._shell && this.adapter._shell());
    var run = (nativeInstall
      ? Promise.resolve().then(function () {
          // 原生插件自行下载/校验/解压/原子落盘，不走 JS 侧 ZIP 管线
          return self.adapter.install(plan, Object.assign({}, opts, { shouldAbort: abort }));
        })
      : ensureJSZip()
        .then(function () {
          return self._downloadPack(plan, Object.assign({}, opts, { shouldAbort: abort }));
        })
        .then(function (packBytes) {
          var installPlan = Object.assign({}, plan, { packBytes: packBytes });
          // 预先把 ZIP 解到内存，Android 适配器按文件写入、PWA 适配器按文件建桶
          if (packBytes && typeof window.JSZip !== 'undefined') {
            return self._unzipInMemory(packBytes).then(function (entries) {
              installPlan._zipEntries = entries;
              return self.adapter.install(installPlan, Object.assign({}, opts, { shouldAbort: abort }));
            });
          }
          // 没有 ZIP 库/没有 pack：按 manifest 逐文件下载
          return self.adapter.install(installPlan, Object.assign({}, opts, { shouldAbort: abort }));
        }))
      .then(function (res) {
        if (res && res.error) throw new Error(res.error);
        if (res && res.failed) throw new Error('应用壳文件写入失败: ' + res.failed);
        // 暂存成功，写 pending 守卫标记（业务壳启动后 markBootOk 清除）
        return Promise.resolve(self.adapter.getCurrentDir ? self.adapter.getCurrentDir() : null).then(function (prevDir) {
          writeLS(LS_PENDING, {
            shellVersion: plan.shellVersion,
            previousDir: prevDir && prevDir.dir ? prevDir.dir : null,
            previousVersion: prevDir && prevDir.shellVersion ? prevDir.shellVersion : '',
            attempts: (readLS(LS_PENDING + '_count', 0) || 0) + 1,
            at: Date.now(),
          });
          dispatch('su:installed', {
            namespace: self.namespace, shellVersion: plan.shellVersion,
            dir: res && res.dir ? res.dir : '', done: res && res.done ? res.done : 0,
          });
          return finish(Object.assign({}, res, { shellVersion: plan.shellVersion, installed: true }));
        });
      })
      .catch(function (err) {
        finish();
        dispatch('su:failed', { namespace: self.namespace, error: (err && err.message) || String(err) });
        throw err;
      });
    this._applyPromise = run.then(function (result) {
      self._applyPromise = null;
      return result;
    }, function (err) {
      self._applyPromise = null;
      throw err;
    });
    return this._applyPromise;
  };

  ShellUpdate.prototype.activate = function (opts) {
    opts = opts || {};
    var version = opts.shellVersion || (readLS(LS_PENDING, null) || {}).shellVersion;
    if (!version) {
      return Promise.reject(new Error('没有待激活的应用壳版本'));
    }
    var self = this;
    var reload = opts.reload !== false;
    var adapterOpts = Object.assign({}, opts, { reload: false });
    return Promise.resolve(this.adapter.activate(version, adapterOpts)).then(function () {
      return Promise.resolve(self.adapter.getCurrentDir ? self.adapter.getCurrentDir() : null).then(function (cur) {
        writeLS(LS_PREVIOUS, cur && cur.shellVersion && cur.shellVersion !== version ? cur : readLS(LS_PREVIOUS, null));
        return null;
      });
    }).then(function () {
      return Promise.resolve(self.adapter._getDirUri ? self.adapter._getDirUri(version) : '').then(function (dir) {
        var old = readLS(LS_CURRENT, {}) || {};
        writeLS(LS_CURRENT, {
          shellVersion: version,
          dir: dir || (self.adapter._bucket ? self.adapter._bucket(version) : (old.dir || '')),
          baseVersion: old.baseVersion || '',
          activatedAt: Date.now(),
        });
        return { shellVersion: version, dir: dir || '' };
      });
    }).then(function (res) {
      return reload ? self._reloadAfterActivate(res) : res;
    });
  };

  ShellUpdate.prototype._reloadAfterActivate = function (res) {
    if (this.platform === 'android' && this.adapter && this.adapter._plugins) {
      try {
        var plugins = this.adapter._plugins();
        if (plugins.WebView && typeof plugins.WebView.reload === 'function') {
          return Promise.resolve(plugins.WebView.reload()).then(function () { return res; });
        }
      } catch (e) {}
    }
    if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
      window.location.reload();
    }
    return Promise.resolve(res);
  };

  ShellUpdate.prototype.rollback = function (opts) {
    opts = opts || {};
    var pending = readLS(LS_PENDING, null);
    var prev = readLS(LS_PREVIOUS, null);
    var self = this;
    function applyRollback() {
      if (prev && prev.shellVersion && self.adapter.activate) {
        writeLS(LS_CURRENT, prev);
        return Promise.resolve(self.adapter.activate(prev.shellVersion, {
          reload: false, persist: opts.persist,
        }));
      }
      if (prev && prev.dir && self.adapter.activateSeed) {
        writeLS(LS_CURRENT, prev);
        return self.adapter.activateSeed(prev.shellVersion, { persist: opts.persist });
      }
      removeLS(LS_CURRENT);
      return Promise.resolve(self.adapter.rollback ? self.adapter.rollback({
        persist: opts.persist, reload: opts.reload, noReload: opts.noReload,
      }) : undefined);
    }
    removeLS(LS_PENDING);
    return applyRollback().then(function () {
      dispatch('su:rolled-back', { namespace: self.namespace, previous: prev || null });
      return { shellVersion: prev ? prev.shellVersion : '' };
    }).then(function (res) {
      if (opts.noReload || opts.reload === false) return res;
      return self._reloadAfterActivate(res);
    });
  };

  ShellUpdate.prototype.markBootOk = function () {
    var self = this;
    // 只清除当前正在运行版本的 pending；避免旧壳慢启动把已安装新版壳的
    // 守卫标记清掉，导致新版壳启动失败时无法回退。
    var pending = readLS(LS_PENDING, null);
    var cur = currentShellVersion();
    var canClear = !pending || !pending.shellVersion || (cur && pending.shellVersion === cur);
    if (canClear) {
      removeLS(LS_PENDING);
      removeLS(LS_PENDING + '_count');
      try {
        var meta = readLS(META_KEY, null);
        if (meta) { meta.pending = null; writeLS(META_KEY, meta); }
      } catch (e) {}
    }
    if (this.adapter && typeof this.adapter.markBootOk === 'function') {
      try { this.adapter.markBootOk(); } catch (e) {}
    }
    // 健康启动后异步清理更旧的壳版本（保留当前/上一版本）
    try { this.cleanup().catch(function () {}); } catch (e) {}
    return Promise.resolve(true);
  };

  // 清理旧壳：保留当前、上一版本与未完成的 pending 版本
  ShellUpdate.prototype.cleanup = function (opts) {
    opts = opts || {};
    var keep = {};
    var cur = currentShellVersion();
    if (cur) keep[cur] = true;
    var prev = readLS(LS_PREVIOUS, null);
    if (prev && prev.shellVersion) keep[prev.shellVersion] = true;
    var pending = readLS(LS_PENDING, null);
    if (pending && pending.shellVersion) keep[pending.shellVersion] = true;
    (opts.keep || []).forEach(function (v) { if (v) keep[v] = true; });
    if (!this.adapter || typeof this.adapter.cleanup !== 'function') {
      return Promise.resolve([]);
    }
    return Promise.resolve(this.adapter.cleanup(Object.keys(keep))).catch(function () { return []; });
  };

  ShellUpdate.prototype._readMeta = function () { return readLS(META_KEY, null); };

  ShellUpdate.prototype.getState = function () {
    return Promise.resolve({
      namespace: this.namespace,
      platform: this.platform,
      currentVersion: currentShellVersion(),
      previous: readLS(LS_PREVIOUS, null),
      pending: readLS(LS_PENDING, null),
    });
  };

  ShellUpdate.prototype.cancel = function () { this._applyToken++; };

  ShellUpdate.AndroidShellAdapter = AndroidShellAdapter;
  ShellUpdate.NativeShellAdapter = NativeShellAdapter;
  ShellUpdate.WebShellAdapter = WebShellAdapter;
  ShellUpdate.compareVersion = compareVersion;
  ShellUpdate.currentBaseVersion = currentBaseVersion;
  ShellUpdate.version = SU_VERSION;

  if (typeof window !== 'undefined') window.ShellUpdate = ShellUpdate;
  if (typeof module !== 'undefined' && module.exports) module.exports = ShellUpdate;
})();
