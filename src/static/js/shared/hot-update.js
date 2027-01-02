(function (global) {
  'use strict';

  /**
   * 统一热更引擎（四端共用）
   * 协议：
   *   <站点根>/hot/release.json   { schema:1, app, version, baseLine, minBase, builtAt,
   *                                 manifest:{ file:'hot/manifest.json', sha256, size } }
   *   <站点根>/hot/<manifest>     { schema:1, app, version, files:[{path,sha256,size}], totalSize }
   *
   * 约定：
   *   - 已安装的客户端只请求 release.json 检查版本；独立 PWA 首次启动另行准备离线资源。
   *   - 原生端（Capacitor）版本号 X.Y.Z：X.Y 为安装包基线，Z 为热更号；
   *     远端基线大于本机基线 → 提示更新安装包；基线相同且 Z 更大 → 热更。
   *   - PWA 端没有安装包概念，统一按版本号大小决定是否热更（不受 minBase 影响）。
   */

  var VERSION = '2.1.0';
  var DEFAULT_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
  var FETCH_TIMEOUT = 8000;
  var LS_AUTO = 'hot_auto_check_update';
  var LS_LAST = 'hot_last_check';
  var LS_BASE_SEEN = 'hot_seen_base_line';
  var LS_DISMISS = 'hot_dismissed_version';
  var HOT_META_CACHE = 'hot-meta';
  var HOT_META_KEY = 'https://hot.local/meta';
  var MAX_BASE_URLS = 8;
  var CHANGELOG_PATH = 'changelog.json';
  var CHANGELOG_TIMEOUT = 6000;
  var CHANGELOG_TTL = 5 * 60 * 1000;
  var CHANGELOG_HISTORY_PAGE = 5;
  var _changelogCache = {};

  // 开发版通道（GitHub 打包开发版）：独立数据源，不参与自动检查与正式通道判定
  var LS_DEV_UNLOCKED = 'hot_dev_unlocked';
  var LS_DEV_INSTALLED = 'hot_dev_installed';
  var DEV_TAP_COUNT = 10;
  var DEV_TAP_GAP_MS = 800;
  var DEV_RELEASE_PATH = 'hot/release.json';
  // 旧设置键兼容（仅用于首次迁移读取）
  var LEGACY_AUTO_KEYS = ['cx_auto_check_update', 'bk_auto_check_update'];

  var CFG = (global.__CX_HOT__ && typeof global.__CX_HOT__ === 'object') ? global.__CX_HOT__ : {};
  var APP = String(CFG.app || 'app');
  var BUILD_VERSION = String(CFG.version || '0.0.0');
  var BASE_LINE = String(CFG.baseLine || baseLineOf(BUILD_VERSION));
  var RELEASE_PATH = String(CFG.releasePath || 'hot/release.json');
  var AUTO_CHECK_DEFAULT = CFG.autoCheckDefault !== false;
  var CHECK_INTERVAL = positiveInt(CFG.checkIntervalMs, DEFAULT_CHECK_INTERVAL);
  var AUTO_DELAY = positiveInt(CFG.autoDelayMs, 1500);
  // PWA 走 HTTP/2·HTTP/3 多路复用，小文件多、RTT 高的网络下并发 6 明显快于 3；原生桥接写入保持 3
  var CONCURRENCY = Math.max(1, Math.min(6, parseInt(CFG.concurrency, 10) || (isNativePlatform() ? 3 : 6)));
  var FETCH_TIMEOUT_MS = positiveInt(CFG.fetchTimeoutMs, FETCH_TIMEOUT);
  var BOOT_SETTLE_MS = positiveInt(CFG.bootSettleMs, 300);
  var BOOT_TIMEOUT_MS = positiveInt(CFG.bootTimeoutMs, 15000);
  var MAX_BOOT_ATTEMPTS = 2;
  var CLEANUP_DELAY = positiveInt(CFG.cleanupDelayMs, 2500);
  var CLEANUP_RETRY = positiveInt(CFG.cleanupRetryMs, 2000);
  var CLEANUP_MAX_RETRY = positiveInt(CFG.cleanupMaxRetries, 60);

  var adapter = null;
  var activeTask = null;
  var activeTaskIsManual = false;
  var currentOperation = null;
  var autoTimer = null;
  var bootWatch = null;
  var bootFailed = false;
  // 新安装 APK / 包更后首次启动：本次需忽略自动检查开关与节流做一次更新检查（只提示不静默下载）
  var startupBasePrompt = false;

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------

  function positiveInt(v, fallback) {
    var n = parseInt(v, 10);
    return (isFinite(n) && n > 0) ? n : fallback;
  }

  function readLS(key) {
    try {
      if (!global.localStorage) return null;
      var v = global.localStorage.getItem(key);
      return v === null || v === undefined ? null : String(v);
    } catch (e) { return null; }
  }

  function writeLS(key, value) {
    try {
      if (global.localStorage) global.localStorage.setItem(key, String(value));
    } catch (e) {}
  }

  function removeLS(key) {
    try { if (global.localStorage) global.localStorage.removeItem(key); } catch (e) {}
  }

  function escHtml(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function formatBytes(n) {
    n = typeof n === 'number' && isFinite(n) && n > 0 ? n : 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function joinUrl(base, path) {
    base = String(base || '');
    if (!/\/$/.test(base)) base += '/';
    return base + String(path || '').replace(/^\/+/, '');
  }

  function ensureTrailingSlash(u) {
    u = String(u || '').trim();
    if (!u) return '';
    return /\/$/.test(u) ? u : u + '/';
  }

  function isSafeRelPath(p) {
    if (typeof p !== 'string' || !p || p.length > 512) return false;
    if (p.indexOf('\\') >= 0 || p.indexOf('\u0000') >= 0 || p.charAt(0) === '/') return false;
    if (/^[a-zA-Z]:/.test(p)) return false;
    var segs = p.split('/');
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i];
      if (!seg || seg === '.' || seg === '..') return false;
      if (/[\u0000-\u001f]/.test(seg)) return false;
    }
    return true;
  }

  function makeCancelError() {
    var e = new Error('CANCELLED');
    e.code = 'CANCELLED';
    return e;
  }

  function isCancelError(e) {
    return !!(e && (e.code === 'CANCELLED' || e.name === 'AbortError'));
  }

  // ---------------------------------------------------------------------------
  // 版本比较
  // ---------------------------------------------------------------------------

  // 本地 Cache Storage 读/哈希/写入并发上限（校验、复用复制、暂存桶切换都走这里）
  var LOCAL_CONCURRENCY = 6;

  function runPool(items, limit, worker) {
    var n = items.length;
    if (!n) return Promise.resolve();
    var index = 0;
    var size = Math.min(Math.max(1, limit || 1), n);
    var workers = [];
    var failure = null;
    for (var w = 0; w < size; w++) {
      workers.push((async function () {
        while (!failure) {
          var idx = index++;
          if (idx >= n) return;
          try { await worker(items[idx], idx); }
          catch (e) { failure = failure || e; }
        }
      })());
    }
    // 等已经开始的读写全部结束，再丢弃暂存桶或重试，避免迟到的写入污染下一轮。
    return Promise.all(workers).then(function () { if (failure) throw failure; });
  }

  function parseSemver(v) {
    if (typeof v !== 'string') return null;
    var m = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(v.trim());
    if (!m) return null;
    return { major: parseInt(m[1], 10), minor: parseInt(m[2], 10), patch: parseInt(m[3] || '0', 10) };
  }

  function compareSemver(a, b) {
    var pa = parseSemver(a);
    var pb = parseSemver(b);
    if (!pa && !pb) return String(a || '') === String(b || '') ? 0 : (String(a || '') < String(b || '') ? -1 : 1);
    if (!pa) return -1;
    if (!pb) return 1;
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
    return 0;
  }

  function baseLineOf(v) {
    var p = parseSemver(v);
    return p ? (p.major + '.' + p.minor) : String(v || '');
  }

  function isNativePlatform() {
    if (CFG.platform === 'android' || CFG.platform === 'ios') return true;
    if (CFG.platform === 'web') return false;
    try {
      var C = global.Capacitor;
      return !!(C && typeof C.isNativePlatform === 'function' && C.isNativePlatform());
    } catch (e) { return false; }
  }

  function releaseBaseInfo(release) {
    if (!release || typeof release !== 'object') return null;
    var baseLine = null;
    var minBase = null;
    if (typeof release.baseLine === 'string' && /^\d+\.\d+$/.test(release.baseLine)) baseLine = parseSemver(release.baseLine);
    if (typeof release.minBase === 'string' && /^\d+\.\d+$/.test(release.minBase)) minBase = parseSemver(release.minBase);
    return { baseLine: baseLine, minBase: minBase };
  }

  function isBelowMinBase(state, release) {
    var info = releaseBaseInfo(release);
    if (!info || !info.minBase) return false;
    var localBase = parseSemver(state.baseLine || baseLineOf(state.baseVersion) || BASE_LINE);
    if (!localBase) return false;
    var min = info.minBase;
    if (localBase.major !== min.major) return localBase.major < min.major;
    return localBase.minor < min.minor;
  }

  // 所有原生热更入口（包括重装和回退）都必须与实际安装包兼容，不能用当前 Web 版本代替它。
  function compatibleHotRelease(state, release) {
    if (!isNativePlatform()) return true;
    if (!state || state.platform === 'web' || !release || !parseSemver(release.version)) return false;
    var local = state.baseLine || baseLineOf(state.baseVersion);
    return !!local && (!state.baseVersion || baseLineOf(state.baseVersion) === local) &&
      local === release.baseLine && local === baseLineOf(release.version) && !isBelowMinBase(state, release);
  }

  function compatiblePending(state) {
    return state && state.pendingVersion && compatibleHotRelease(state, {
      version: state.pendingVersion, baseLine: baseLineOf(state.pendingVersion)
    });
  }

  function classifyVersion(remoteVersion, state, release) {
    state = state || {};
    var remote = parseSemver(remoteVersion);
    if (!remote) return 'none';
    var currentVersion = state.activeVersion || BUILD_VERSION;
    var current = parseSemver(currentVersion);
    if (!current) return 'none';
    if (isNativePlatform()) {
      // minBase 仅用于原生端的兼容性兜底；PWA 没有安装包概念，永远走热更
      if (isBelowMinBase(state, release)) return 'base';
      var localBase = parseSemver(state.baseLine || BASE_LINE) || parseSemver(baseLineOf(state.baseVersion || BUILD_VERSION));
      var remoteBase = parseSemver(baseLineOf(remoteVersion));
      if (localBase && remoteBase) {
        var baseCmp = compareSemver(remoteBase.major + '.' + remoteBase.minor, localBase.major + '.' + localBase.minor);
        if (baseCmp > 0) return 'base';
        if (baseCmp < 0) return 'none';
        return compareSemver(remoteVersion, currentVersion) > 0 ? 'hot' : 'none';
      }
      return compareSemver(remoteVersion, currentVersion) > 0 ? 'hot' : 'none';
    }
    return compareSemver(remoteVersion, currentVersion) > 0 ? 'hot' : 'none';
  }

  // ---------------------------------------------------------------------------
  // 校验 / 差异
  // ---------------------------------------------------------------------------

  function validateRelease(rel, expectedApp) {
    if (!rel || typeof rel !== 'object') throw new Error('release.json 格式无效');
    if (rel.schema !== 1) throw new Error('release.json schema 不支持: ' + rel.schema);
    if (!rel.app || typeof rel.app !== 'string') throw new Error('release.json 缺少 app');
    if (expectedApp && rel.app !== expectedApp) throw new Error('release.json app 不匹配: ' + rel.app);
    if (!parseSemver(rel.version)) throw new Error('release.json version 无效: ' + rel.version);
    if (typeof rel.baseLine !== 'string' || !/^\d+\.\d+$/.test(rel.baseLine)) throw new Error('release.json baseLine 无效');
    if (rel.minBase !== undefined && rel.minBase !== null && typeof rel.minBase !== 'string') {
      throw new Error('release.json minBase 无效');
    }
    if (typeof rel.minBase === 'string' && !/^\d+\.\d+$/.test(rel.minBase)) {
      throw new Error('release.json minBase 无效');
    }
    var mf = rel.manifest;
    if (!mf || typeof mf !== 'object') throw new Error('release.json 缺少 manifest');
    if (typeof mf.file !== 'string' || !isSafeRelPath(mf.file)) throw new Error('release.json manifest.file 无效');
    if (typeof mf.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(mf.sha256)) throw new Error('release.json manifest.sha256 无效');
    if (typeof mf.size !== 'number' || !isFinite(mf.size) || mf.size < 0) throw new Error('release.json manifest.size 无效');
    return rel;
  }

  function validateManifest(m, expectedVersion, expectedApp) {
    if (!m || typeof m !== 'object') throw new Error('manifest 格式无效');
    if (m.schema !== 1) throw new Error('manifest schema 不支持: ' + m.schema);
    if (!m.app || typeof m.app !== 'string') throw new Error('manifest 缺少 app');
    if (expectedApp && m.app !== expectedApp) throw new Error('manifest app 不匹配: ' + m.app);
    if (!m.version || typeof m.version !== 'string') throw new Error('manifest 缺少 version');
    if (expectedVersion && m.version !== expectedVersion) throw new Error('manifest version 不匹配: ' + m.version);
    if (!Array.isArray(m.files) || !m.files.length) throw new Error('manifest 文件列表为空');
    if (m.files.length > 50000) throw new Error('manifest 文件数量过多');
    var seen = {};
    var files = [];
    var total = 0;
    for (var i = 0; i < m.files.length; i++) {
      var f = m.files[i];
      if (!f || typeof f !== 'object') throw new Error('manifest 文件项无效');
      if (typeof f.path !== 'string' || !isSafeRelPath(f.path)) throw new Error('manifest 路径无效: ' + f.path);
      if (seen[f.path]) throw new Error('manifest 路径重复: ' + f.path);
      if (typeof f.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(f.sha256)) throw new Error('manifest sha256 无效: ' + f.path);
      if (typeof f.size !== 'number' || !isFinite(f.size) || f.size < 0) throw new Error('manifest size 无效: ' + f.path);
      seen[f.path] = true;
      var item = { path: f.path, sha256: f.sha256.toLowerCase(), size: Math.floor(f.size) };
      files.push(item);
      total += item.size;
    }
    if (!seen['index.html']) throw new Error('manifest 缺少 index.html');
    return {
      schema: 1,
      app: m.app,
      version: m.version,
      files: files,
      totalSize: total
    };
  }

  function computeDiff(localManifest, remoteManifest, currentVersion) {
    var map = {};
    if (localManifest && localManifest.version === (currentVersion || remoteManifest.version) && Array.isArray(localManifest.files)) {
      for (var i = 0; i < localManifest.files.length; i++) {
        map[localManifest.files[i].path] = localManifest.files[i];
      }
    }
    var changed = [];
    var reused = [];
    var totalBytes = 0;
    var reusedBytes = 0;
    for (var j = 0; j < remoteManifest.files.length; j++) {
      var f = remoteManifest.files[j];
      var l = map[f.path];
      if (l && l.sha256 === f.sha256 && l.size === f.size) {
        reused.push(f);
        reusedBytes += f.size;
      } else {
        changed.push(f);
        totalBytes += f.size;
      }
    }
    return { changed: changed, reused: reused, totalBytes: totalBytes, reusedBytes: reusedBytes };
  }

  // ---------------------------------------------------------------------------
  // SHA-256（纯 JS 兜底 + WebCrypto 优先）
  // ---------------------------------------------------------------------------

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

  function toHexBytes(bytes) {
    var hex = '';
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      hex += h.length === 1 ? '0' + h : h;
    }
    return hex;
  }

  function sha256Pure(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    var bitLen = bytes.length * 8;
    var withPad = ((bytes.length + 9 + 63) >> 6) << 6;
    var buf = new Uint8Array(withPad);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    var lenHi = Math.floor(bitLen / 0x100000000);
    var lenLo = bitLen >>> 0;
    buf[withPad - 8] = (lenHi >>> 24) & 0xff;
    buf[withPad - 7] = (lenHi >>> 16) & 0xff;
    buf[withPad - 6] = (lenHi >>> 8) & 0xff;
    buf[withPad - 5] = lenHi & 0xff;
    buf[withPad - 4] = (lenLo >>> 24) & 0xff;
    buf[withPad - 3] = (lenLo >>> 16) & 0xff;
    buf[withPad - 2] = (lenLo >>> 8) & 0xff;
    buf[withPad - 1] = lenLo & 0xff;

    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Int32Array(64);

    for (var off = 0; off < withPad; off += 64) {
      for (var i = 0; i < 16; i++) {
        var j = off + i * 4;
        w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) | 0;
      }
      for (var t = 16; t < 64; t++) {
        var w15 = w[t - 15], w2 = w[t - 2];
        var s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
        var s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (var r = 0; r < 64; r++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ ((~e) & g);
        var temp1 = (h + S1 + ch + SHA256_K[r] + w[r]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }

    var out = new Uint8Array(32);
    var hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (var k = 0; k < 8; k++) {
      out[k * 4] = (hs[k] >>> 24) & 0xff;
      out[k * 4 + 1] = (hs[k] >>> 16) & 0xff;
      out[k * 4 + 2] = (hs[k] >>> 8) & 0xff;
      out[k * 4 + 3] = hs[k] & 0xff;
    }
    return toHexBytes(out);
  }

  function sha256HexSync(input) {
    try {
      if (typeof global.Buffer !== 'undefined' && global.Buffer.isBuffer && global.Buffer.isBuffer(input)) {
        // 仅用于单测比对，优先纯 JS 保持一致
      }
    } catch (e) {}
    return sha256Pure(input);
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    var out = unescape(encodeURIComponent(str));
    var arr = new Uint8Array(out.length);
    for (var i = 0; i < out.length; i++) arr[i] = out.charCodeAt(i);
    return arr;
  }

  function bytesToBase64(bytes) {
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      var end = Math.min(i + chunk, bytes.length);
      var part = '';
      for (var j = i; j < end; j++) part += String.fromCharCode(bytes[j]);
      bin += part;
    }
    if (typeof global.btoa === 'function') return global.btoa(bin);
    if (typeof global.Buffer !== 'undefined') return global.Buffer.from(bin, 'binary').toString('base64');
    throw new Error('base64 编码不可用');
  }

  async function sha256Hex(bytes) {
    try {
      if (global.crypto && global.crypto.subtle && typeof global.crypto.subtle.digest === 'function') {
        var buf = await global.crypto.subtle.digest('SHA-256', bytes);
        return toHexBytes(new Uint8Array(buf));
      }
    } catch (e) {}
    return sha256Pure(bytes);
  }

  // ---------------------------------------------------------------------------
  // 弹层（优先复用各端 CX.openDialog / BK.openDialog；缺失时回退内置样式）
  // ---------------------------------------------------------------------------

  function ensureStyles() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('cx-hot-style')) return;
    var style = document.createElement('style');
    style.id = 'cx-hot-style';
    style.textContent = [
      '.hot-mask{position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.48);display:flex;align-items:center;justify-content:center;z-index:99990;padding:16px;box-sizing:border-box;}',
      '.hot-dialog{width:100%;max-width:360px;background:var(--surface,#fff);color:var(--text,#222);border-radius:16px;box-shadow:0 16px 48px rgba(0,0,0,.28);padding:20px 18px 16px;box-sizing:border-box;font-family:inherit;line-height:1.5;}',
      '.hot-title{font-size:17px;font-weight:600;margin:0 0 10px;}',
      '.hot-desc{font-size:14px;color:var(--text-muted,#666);margin:0 0 16px;white-space:pre-line;word-break:break-word;}',
      '.hot-actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;}',
      '.hot-btn{min-width:84px;min-height:44px;border-radius:10px;border:1px solid var(--border,#ddd);background:transparent;color:var(--text,#222);font-size:14px;font-weight:500;cursor:pointer;padding:0 14px;}',
      '.hot-btn.primary{background:var(--brand,#4f7cff);border-color:var(--brand,#4f7cff);color:#fff;}',
      '.hot-progress{height:8px;flex:none;border-radius:4px;background:var(--border,#e5e5e5);overflow:hidden;margin:4px 0 12px;}',
      '[data-hot="cancel"]:disabled{opacity:.5;cursor:default;}',
      '.hot-bar{height:100%;width:0%;background:var(--brand,#4f7cff);}',
      '.hot-status{font-size:13px;line-height:1.6;color:var(--text-muted,#666);min-height:3.2em;white-space:pre-line;overflow-wrap:anywhere;font-variant-numeric:tabular-nums;}',
      '.cx-dialog > .hot-progress,.bk-dialog > .hot-progress{margin:4px 16px 10px;}',
      '.cx-dialog > .hot-status,.bk-dialog > .hot-status{margin:0 16px;padding-bottom:6px;}',
      '.hot-cl[data-hot-cl]{margin:0;padding:10px 16px 8px;border-top:1px solid var(--border,#e5e5e5);}',
      '.hot-cl .hot-cl-head{font-size:12px;color:var(--text-muted,#999);margin-bottom:6px;}',
      '.hot-cl-loading{font-size:12px;color:var(--text-muted,#999);padding:4px 0;}',
      '.hot-cl-inline{max-height:28vh;overflow-y:auto;-webkit-overflow-scrolling:touch;font-size:13px;line-height:1.6;color:var(--text,#333);}',
      '.hot-cl-note{font-size:12px;color:var(--text-muted,#888);margin-bottom:4px;}',
      '.hot-cl-empty{font-size:12px;color:var(--text-muted,#999);padding:4px 0;}',
      '.hot-cl-item{padding:6px 0;border-bottom:1px solid var(--border,#f0f0f0);}',
      '.hot-cl-item:last-child{border-bottom:none;}',
      '.hot-cl-ver{font-weight:600;color:var(--brand,#3D8A5A);margin-bottom:2px;}',
      '.hot-cl-date{font-weight:400;color:var(--text-muted,#999);font-size:12px;margin-left:2px;}',
      '.hot-cl-group{margin:3px 0;}',
      '.hot-cl-tag{display:inline-block;font-size:12px;font-weight:600;}',
      '.hot-cl-tag-new{color:#16a34a;}',
      '.hot-cl-tag-opt{color:var(--brand,#3D8A5A);}',
      '.hot-cl-tag-fix{color:#dc2626;}',
      '.hot-cl-item .hot-cl-ul{margin:1px 0 2px 16px;padding:0;font-size:13px;color:var(--text,#333);}',
      '.hot-cl-hist-link{display:block;width:100%;margin-top:6px;padding:4px 0;border:none;background:transparent;text-align:left;color:var(--brand,#3D8A5A);font-size:13px;font-weight:600;cursor:pointer;}',
      '.hot-cl-hist-head{display:flex;align-items:center;gap:8px;padding:12px 16px 8px;border-bottom:1px solid var(--border,#e5e5e5);}',
      '.hot-cl-back{border:none;background:transparent;color:var(--brand,#3D8A5A);font-size:14px;font-weight:600;cursor:pointer;padding:2px 6px 2px 0;}',
      '.hot-cl-hist-title{font-size:15px;font-weight:600;color:var(--heading,#1A1918);}',
      '.hot-cl-list{padding:4px 16px 12px;max-height:52vh;overflow-y:auto;-webkit-overflow-scrolling:touch;font-size:13px;line-height:1.6;color:var(--text,#333);}',
      '.hot-cl-more{width:100%;margin-top:6px;padding:9px;border:1px solid var(--border,#E5E2DD);border-radius:8px;background:transparent;color:var(--text-muted,#999);font-size:13px;cursor:pointer;}',
      '.hot-dialog-x{position:absolute;top:8px;right:8px;width:28px;height:28px;border:none;border-radius:50%;background:var(--surface-alt,#f1f0ed);color:var(--text-muted,#888);font-size:18px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;z-index:2;-webkit-tap-highlight-color:transparent;}',
      '.cx-dialog-confirm.hot-dialog-ok{color:var(--brand,#3D8A5A)!important;font-weight:600;}',
      '.hot-toast{position:fixed;top:0;left:0;right:0;z-index:9999;display:flex;align-items:center;gap:10px;padding:calc(10px + env(safe-area-inset-top,0px)) 14px 10px;background:var(--brand,#3D8A5A);color:#fff;font-size:13px;box-shadow:0 2px 10px rgba(0,0,0,.15);}',
      '.hot-toast-text{flex:1;font-weight:500;line-height:1.4;}',
      '.hot-toast-action{background:rgba(255,255,255,.25);border:none;color:#fff;font-size:12px;font-weight:600;padding:5px 10px;border-radius:6px;cursor:pointer;white-space:nowrap;}',
      '.hot-toast-close{background:none;border:none;color:rgba(255,255,255,.85);font-size:18px;line-height:1;cursor:pointer;padding:2px 4px;}',
      '.hot-dev-tap-target{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:manipulation;}',
      // 展开时利用竖屏留白，旧 WebView 不支持 :has 时仍沿用宿主的可滚动高度。
      '[id^="hotDialog"]>[role="dialog"]:has(>.hot-dev-zone [aria-expanded="true"]){max-height:min(91vh,100%);}',
      // 限定到面板内部，避免经典主题的全局重置清空边距。
      '.hot-dev-zone[data-hot-dev-zone]{padding:2px 16px 6px;border-top:1px solid var(--border,#e5e5e5);font-size:13px;line-height:1.5;color:var(--text,#222);text-align:left;overflow-wrap:anywhere;box-sizing:border-box;}',
      '.hot-dialog>.hot-dev-zone{padding-inline:0;margin-top:10px;}',
      '.hot-dev-zone [hidden]{display:none!important;}',
      '.hot-dev-zone + * [data-hot-restore]{display:none;}',
      '.hot-dev-head,.hot-dev-row,.hot-dev-actions{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;}',
      '.hot-dev-zone button{min-width:44px;min-height:44px;padding:4px;border:0;border-radius:9px;background:transparent;color:var(--brand,#3d8059);font:inherit;font-weight:600;cursor:pointer;touch-action:manipulation;}',
      '.hot-dev-zone [data-dev="toggle"]{color:inherit;flex:1;text-align:left;padding-left:0;font-size:14px;}',
      '.hot-dev-zone [data-dev="toggle"]:after{content:"";display:inline-block;width:6px;height:6px;border-right:1.5px solid;border-bottom:1.5px solid;transform:rotate(-45deg);margin:0 0 2px 8px;}',
      '.hot-dev-zone [aria-expanded="true"]:after{transform:rotate(45deg);margin-bottom:3px;}',
      '.hot-dev-zone .hot-dev-card{border:1px solid var(--border,#ddd);border-radius:12px;padding:9px 11px;margin-top:8px;}',
      '.hot-dev-row strong{font-size:14px;}.hot-dev-version,.hot-dev-meta{font-variant-numeric:tabular-nums;}',
      '.hot-dev-zone .hot-dev-meta{display:flex;flex-wrap:wrap;gap:0 10px;color:var(--text-secondary,var(--text,#555));font-size:12px;margin:2px 0 6px;}',
      '.hot-dev-meta span{white-space:nowrap;}.hot-dev-note{flex:1 1 108px;min-width:0;}',
      '.hot-dev-zone .hot-dev-btn{padding:6px 12px;border:1px solid currentColor;}',
      '.hot-dev-zone button:disabled,.hot-dev-zone [data-dev="hide"]{color:inherit;font-weight:400;opacity:.72;}',
      '.hot-dev-zone button:disabled{cursor:default;border-color:var(--border,#ddd);}',
      '.hot-dev-zone button:enabled:active{background:var(--surface-alt,rgba(128,128,128,.12));}',
      '.hot-dev-zone [data-dev-line="pending"]{color:var(--brand,#3d8059);font-weight:600;}',
      '.hot-dev-zone .hot-dev-actions{margin-top:2px;}.hot-dev-actions [data-dev="hide"]{margin-left:auto;}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  function findAction(target) {
    var el = target;
    while (el && el.getAttribute) {
      if (el.getAttribute('data-hot')) return el;
      el = el.parentNode;
    }
    return null;
  }

  function getDialogHost() {
    try {
      if (global.CX && typeof global.CX.openDialog === 'function') {
        return { prefix: 'cx', open: function (o) { return global.CX.openDialog(o); } };
      }
      if (global.BK && typeof global.BK.openDialog === 'function') {
        return { prefix: 'bk', open: function (o) { return global.BK.openDialog(o); } };
      }
    } catch (e) {}
    return null;
  }

  function detectDialogPrefix() {
    var host = getDialogHost();
    return host ? host.prefix : 'hot';
  }

  function dialogClassNames(prefix) {
    if (prefix === 'cx' || prefix === 'bk') {
      return {
        dialog: prefix + '-dialog',
        title: prefix + '-dialog-title',
        desc: prefix + '-dialog-desc',
        actions: prefix + '-dialog-actions',
        cancel: prefix + '-dialog-cancel',
        confirm: prefix + '-dialog-confirm'
      };
    }
    return {
      dialog: 'hot-dialog',
      title: 'hot-title',
      desc: 'hot-desc',
      actions: 'hot-actions',
      cancel: 'hot-btn',
      confirm: 'hot-btn primary'
    };
  }

  function openOverlay(html, opts) {
    opts = opts || {};
    if (typeof document === 'undefined') throw new Error('无 DOM 环境');
    ensureStyles();
    var mask = document.createElement('div');
    mask.className = 'hot-mask';
    mask.innerHTML = html;
    document.body.appendChild(mask);
    var closed = false;
    var backKind = null;
    var unlock = null;
    try {
      if (global.CX && typeof global.CX.lockOverlayScroll === 'function') unlock = global.CX.lockOverlayScroll(mask);
      else if (global.BK && typeof global.BK.lockOverlayScroll === 'function') unlock = global.BK.lockOverlayScroll(mask);
    } catch (e) {}

    function close() {
      if (closed) return;
      closed = true;
      try { if (mask.parentNode) mask.parentNode.removeChild(mask); } catch (e) {}
      try {
        if (backKind === 'cx' && global.CX && global.CX.backStack && global.CX.backStack.pop) global.CX.backStack.pop();
        else if (backKind === 'bk' && global.BK && global.BK.backStack && global.BK.backStack.pop) global.BK.backStack.pop();
      } catch (e) {}
      try { if (unlock && typeof unlock === 'function') unlock(); } catch (e) {}
      if (typeof opts.onClose === 'function') {
        try { opts.onClose(); } catch (e) {}
      }
    }

    var backHandler = function () {
      if (typeof opts.onBack === 'function') {
        try { opts.onBack(); } catch (e) {}
      } else if (!opts.progress) {
        close();
      }
    };
    try {
      if (global.CX && global.CX.backStack && global.CX.backStack.push) {
        backKind = 'cx';
        global.CX.backStack.push(backHandler);
      } else if (global.BK && global.BK.backStack && global.BK.backStack.push) {
        backKind = 'bk';
        global.BK.backStack.push(backHandler);
      }
    } catch (e) {}

    if (!opts.progress) {
      mask.addEventListener('click', function (e) {
        if (e.target === mask && !opts.noMaskDismiss) close();
      });
    }
    return { mask: mask, close: close };
  }

  var dialogSeq = 0;

  function openDialogHtml(html, opts, prefix) {
    opts = opts || {};
    // 宿主 CX/BK.openDialog 路径不会经过 openOverlay，必须在这里注入 hot-* / hot-cl-* 样式
    ensureStyles();
    if (prefix === 'cx' || prefix === 'bk') {
      var host = getDialogHost();
      if (host && host.prefix === prefix) {
        var dlg = null;
        try {
          dlg = host.open({
            id: 'hotDialog' + (++dialogSeq) + Date.now(),
            html: html,
            onClose: opts.onClose,
            noMaskDismiss: !!opts.noMaskDismiss
          });
        } catch (e) { dlg = null; }
        if (dlg && dlg.mask) {
          // 部分 CX/BK 宿主不处理 noMaskDismiss，避免误触遮罩直接取消下载。
          if (opts.noMaskDismiss) {
            var mask = dlg.mask;
            var block = function (e) {
              if (e && e.target === mask) {
                try { e.preventDefault(); } catch (err) {}
                try { e.stopImmediatePropagation(); } catch (err) {}
              }
            };
            try {
              mask.addEventListener('click', block, true);
              mask.addEventListener('touchstart', block, true);
              mask.addEventListener('touchmove', block, true);
              mask.addEventListener('touchend', block, true);
            } catch (e) {}
          }
          return { mask: dlg.mask, close: function () { try { dlg.close(); } catch (e) {} } };
        }
      }
    }
    return openOverlay(html, opts);
  }

  // 构建操作弹框 HTML（新建弹框与“检查中 → 结果”复用同一个弹框共用）
  function buildActionDialogHtml(o, prefix) {
    var cls = dialogClassNames(prefix);
    var clCfg = o.changelog || null;
    var clBlock = '';
    if (clCfg) {
      clBlock = '<div class="hot-cl" data-hot-cl>' +
        '<div class="hot-cl-head">更新内容</div>' +
        '<div class="hot-cl-inline" data-hot-cl-inline></div>' +
        '<div class="hot-cl-loading" data-hot-cl-loading>正在加载更新内容…</div>' +
        '<button class="hot-cl-hist-link" data-hot="history" type="button" style="display:none;">📖 历史版本 ›</button>' +
        '</div>';
    }
    var restoreAttr = o.cancelClickValue === 'restore' ? ' data-hot-restore' : '';
    var cancelText = o.cancelText ? '<button class="' + cls.cancel + '" data-hot="later"' + restoreAttr + ' type="button">' + escHtml(o.cancelText) + '</button>' : '';
    var extraText = o.extraText ? '<button class="' + cls.cancel + '" data-hot="extra" type="button">' + escHtml(o.extraText) + '</button>' : '';
    return '<div class="' + cls.dialog + '" role="dialog" aria-modal="true" style="position:relative;">' +
      '<button class="hot-dialog-x" data-hot="close" type="button" aria-label="关闭">×</button>' +
      '<div class="' + cls.title + '">' + escHtml(o.title || '') + '</div>' +
      '<div class="' + cls.desc + '">' + escHtml(o.desc || '') + '</div>' +
      clBlock +
      '<div class="' + cls.actions + '">' + cancelText + extraText +
      '<button class="' + cls.confirm + ' hot-dialog-ok" data-hot="confirm" type="button">' + escHtml(o.confirmText || '确定') + '</button>' +
      '</div></div>';
  }

  // 把操作弹框内容渲染到已有遮罩上（新建弹框和复用“检查中”弹框都走这里）
  function mountActionDialog(o, overlay, prefix, registerClose) {
    var cls = dialogClassNames(prefix);
    return new Promise(function (resolve) {
      var decided = false;
      var clCfg = o.changelog || null;
      overlay.mask.innerHTML = buildActionDialogHtml(o, prefix);
      setupDialogDevHooks(overlay, prefix, o);
      var histOverlay = null;
      var clView = null;
      function closeHistory() {
        var h = histOverlay;
        histOverlay = null;
        if (!h) return;
        try { h.close(); } catch (e) {}
      }
      function finish(v) {
        if (decided) return;
        decided = true;
        stopDevRequests(overlay.mask);
        closeHistory();
        resolve(v);
        try { overlay.close(); } catch (e) {}
      }
      function onHostClose() {
        if (decided) return;
        decided = true;
        stopDevRequests(overlay.mask);
        closeHistory();
        resolve(o.cancelValue || 'later');
      }
      // 切换到开发通道不是用户选择“稍后”，不能因此屏蔽同版本的正式更新提醒。
      overlay.mask._hotSwitchChannel = function () { finish('developer'); };
      if (typeof registerClose === 'function') registerClose(onHostClose);
      overlay.mask.addEventListener('click', function (e) {
        var btn = findAction(e.target);
        if (!btn) return;
        var act = btn.getAttribute('data-hot');
        if (act === 'confirm') finish(o.confirmValue || 'confirm');
        else if (act === 'later') finish(o.cancelClickValue || o.cancelValue || 'later');
        else if (act === 'extra') finish(o.extraValue || 'extra');
        else if (act === 'close') finish(o.cancelValue || 'later');
        else if (act === 'history') openHistoryPanel();
      });

      function openHistoryPanel() {
        if (!clView || !clView.history.length || histOverlay || decided) return;
        var versions = clView.history;
        var histHtml = '<div class="' + cls.dialog + '" role="dialog" aria-modal="true">' +
          '<div class="hot-cl-hist-head">' +
          '<button class="hot-cl-back" data-hot="hist-back" type="button">← 返回</button>' +
          '<span class="hot-cl-hist-title">📖 历史版本</span>' +
          '</div>' +
          '<div class="hot-cl-list" data-hot-cl-hist-list></div>' +
          '</div>';
        histOverlay = openDialogHtml(histHtml, {
          onClose: function () { histOverlay = null; }
        }, prefix);
        var hm = histOverlay.mask;
        var listEl = hm.querySelector('[data-hot-cl-hist-list]');
        var shown = 0;
        function renderPage() {
          if (!listEl) return;
          var oldMore = listEl.querySelector('.hot-cl-more');
          if (oldMore && oldMore.parentNode) oldMore.parentNode.removeChild(oldMore);
          var end = Math.min(shown + CHANGELOG_HISTORY_PAGE, versions.length);
          var pageHtml = renderChangelogVersions(versions.slice(shown, end), clView.list, true);
          if (pageHtml) {
            var tmp = document.createElement('div');
            tmp.innerHTML = pageHtml;
            while (tmp.firstChild) listEl.appendChild(tmp.firstChild);
          }
          shown = end;
          if (shown < versions.length) {
            var more = document.createElement('button');
            more.type = 'button';
            more.className = 'hot-cl-more';
            more.setAttribute('data-hot', 'hist-more');
            more.textContent = '更多（还有 ' + (versions.length - shown) + ' 个版本）';
            listEl.appendChild(more);
          }
        }
        renderPage();
        hm.addEventListener('click', function (e) {
          var btn = findAction(e.target);
          if (!btn) return;
          var act = btn.getAttribute('data-hot');
          if (act === 'hist-back') closeHistory();
          else if (act === 'hist-more') renderPage();
        });
      }

      if (clCfg) {
        var clEl = overlay.mask.querySelector('[data-hot-cl]');
        var inlineEl = overlay.mask.querySelector('[data-hot-cl-inline]');
        var loadingEl = overlay.mask.querySelector('[data-hot-cl-loading]');
        var histBtn = overlay.mask.querySelector('[data-hot="history"]');
        Promise.resolve().then(function () {
          if (typeof clCfg.load === 'function') return clCfg.load();
          return clCfg.data || null;
        }).then(function (data) {
          if (decided) return;
          clView = data ? selectChangelogView(data, {
            current: clCfg.current,
            latest: clCfg.latest,
            inline: clCfg.inline || 'none'
          }) : null;
          if (loadingEl) loadingEl.style.display = 'none';
          if (!clView || (!clView.inline.length && !clView.history.length)) {
            if (clEl) clEl.style.display = 'none';
            return;
          }
          if (inlineEl) {
            inlineEl.innerHTML = clView.inline.length
              ? renderChangelogVersions(clView.inline, clView.list)
              : '<div class="hot-cl-empty">暂无更新说明</div>';
          }
          if (histBtn && clView.history.length) histBtn.style.display = '';
        }).catch(function () {
          if (decided) return;
          if (loadingEl) loadingEl.style.display = 'none';
          if (clEl) clEl.style.display = 'none';
        });
      }
    });
  }

  function showActionDialog(o) {
    // 无 DOM 且无宿主弹窗环境（如 Node 单测）：不渲染界面，按“知道了/取消”默认值返回，避免误触发刷新/更新动作
    if (typeof document === 'undefined' && !getDialogHost()) {
      return Promise.resolve(o && o.confirmValue === 'ok' ? 'ok' : (o && o.cancelValue ? o.cancelValue : 'later'));
    }
    var prefix = detectDialogPrefix();
    var html = buildActionDialogHtml(o, prefix);
    var closeHandler = null;
    var overlay = openDialogHtml(html, {
      onClose: function () {
        var h = closeHandler;
        closeHandler = null;
        if (h) { try { h(); } catch (e) {} }
      }
    }, prefix);
    return mountActionDialog(o, overlay, prefix, function (fn) { closeHandler = fn; });
  }

  function showProgressOverlay(title, initialText) {
    var prefix = detectDialogPrefix();
    var cls = dialogClassNames(prefix);
    var html = '<div class="' + cls.dialog + '" role="dialog" aria-modal="true">' +
      '<div class="' + cls.title + '">' + escHtml(title) + '</div>' +
      '<div class="hot-progress" role="progressbar" aria-label="' + escHtml(title) + '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="hot-bar" id="hotProgressBar"></div></div>' +
      '<div class="hot-status" id="hotProgressText">' + escHtml(initialText || '') + '</div>' +
      '<div class="' + cls.actions + '"><button class="' + cls.cancel + '" data-hot="cancel" type="button">取消</button></div>' +
      '</div>';
    var cancelCb = null;
    var finished = false;
    var overlay = openDialogHtml(html, {
      progress: true,
      noMaskDismiss: true,
      onClose: function () {
        if (finished) return;
        finished = true;
        if (typeof cancelCb === 'function') cancelCb();
      }
    }, prefix);
    var barEl = overlay.mask.querySelector('#hotProgressBar');
    var textEl = overlay.mask.querySelector('#hotProgressText');
    var cancelEl = overlay.mask.querySelector('[data-hot="cancel"]');
    overlay.mask.addEventListener('click', function (e) {
      var btn = findAction(e.target);
      if (btn && btn.getAttribute('data-hot') === 'cancel' && typeof cancelCb === 'function') cancelCb();
    });
    return {
      update: function (text, pct, detail) {
        var showPct = (typeof pct === 'number' && isFinite(pct));
        var clamped = showPct ? Math.max(0, Math.min(100, Math.round(pct))) : 0;
        if (textEl) textEl.textContent = (text || '') + (showPct ? (text ? ' · ' : '') + clamped + '%' : '') +
          (detail ? '\n' + detail : '');
        if (barEl && showPct) {
          barEl.style.width = clamped + '%';
          if (barEl.parentNode) barEl.parentNode.setAttribute('aria-valuenow', String(clamped));
        }
      },
      setCancellable: function (enabled) { if (cancelEl) cancelEl.disabled = !enabled; },
      onCancel: function (cb) { cancelCb = cb; },
      close: function () {
        if (finished) return;
        finished = true;
        overlay.close();
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 请求
  // ---------------------------------------------------------------------------

  function fetchWithTimeout(url, options, timeoutMs, externalSignal, readBody) {
    return new Promise(function (resolve, reject) {
      if (externalSignal && externalSignal.aborted) { reject(makeCancelError()); return; }
      var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var finished = false;
      var timer = null;
      function cleanup() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (externalSignal) {
          try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (e) {}
        }
      }
      function onExternalAbort() {
        if (finished) return;
        finished = true;
        cleanup();
        try { if (controller) controller.abort(); } catch (e) {}
        reject(makeCancelError());
      }
      function onTimeout() {
        if (finished) return;
        finished = true;
        cleanup();
        try { if (controller) controller.abort(); } catch (e) {}
        reject(new Error('请求超时'));
      }
      // 响应头不代表下载完成。收到数据时重新计时，慢速大文件可继续，断流仍可取消和超时。
      function resetTimeout() {
        if (finished) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(onTimeout, timeoutMs || FETCH_TIMEOUT_MS);
      }
      resetTimeout();
      if (externalSignal) {
        try { externalSignal.addEventListener('abort', onExternalAbort); } catch (e) {}
      }
      var opts = {};
      if (options) {
        for (var k in options) {
          if (Object.prototype.hasOwnProperty.call(options, k)) opts[k] = options[k];
        }
      }
      if (controller) opts.signal = controller.signal;
      var p;
      try {
        p = global.fetch(url, opts);
      } catch (e) {
        finished = true;
        cleanup();
        reject(e);
        return;
      }
      Promise.resolve(p).then(function (res) {
        if (!finished) return readBody ? readBody(res, resetTimeout) : res;
      }).then(function (res) {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(res);
      }, function (err) {
        if (finished) return;
        finished = true;
        cleanup();
        reject(err);
      });
    });
  }

  function collectUrls(value, out) {
    if (!value) return;
    if (typeof value === 'string') {
      if (/^https?:\/\//i.test(value)) out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) collectUrls(value[i], out);
      return;
    }
    if (typeof value === 'object') {
      var keys = Object.keys(value);
      for (var k = 0; k < keys.length; k++) collectUrls(value[keys[k]], out);
    }
  }

  function getBaseUrls() {
    var out = [];
    if (CFG.baseUrl) collectUrls(CFG.baseUrl, out);
    if (CFG.baseUrls) collectUrls(CFG.baseUrls, out);
    if (!isNativePlatform()) {
      try {
        if (global.location && global.location.origin && global.location.origin !== 'null') {
          out.unshift(global.location.origin + '/');
        }
      } catch (e) {}
    } else {
      try { collectUrls(global.CX_SERVERS, out); } catch (e) {}
      try { collectUrls(global.BK_SERVERS, out); } catch (e) {}
      try { collectUrls(global.REMOTE_CONFIG, out); } catch (e) {}
    }
    var seen = {};
    var result = [];
    for (var i = 0; i < out.length && result.length < MAX_BASE_URLS; i++) {
      var u = ensureTrailingSlash(out[i]);
      if (!u || seen[u]) continue;
      seen[u] = true;
      result.push(u);
    }
    return result;
  }

  async function fetchText(url, signal, label) {
    return fetchWithTimeout(url, { cache: 'no-store' }, FETCH_TIMEOUT_MS, signal, function (res) {
      if (!res || !res.ok) throw new Error((label || '请求') + '失败: HTTP ' + (res ? res.status : '?'));
      return res.text();
    });
  }

  async function fetchRelease(baseUrls, signal) {
    var lastErr = null;
    for (var i = 0; i < baseUrls.length; i++) {
      var base = baseUrls[i];
      try {
        var url = joinUrl(base, RELEASE_PATH);
        url += (url.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now();
        var text = await fetchText(url, signal, 'release.json');
        var json = null;
        try { json = JSON.parse(text); } catch (e) { throw new Error('release.json 解析失败'); }
        validateRelease(json, APP);
        if (json.channel === 'dev' || isDevVersionLabel(json.version)) throw new Error('正式站点返回了开发版清单');
        return { release: json, base: base };
      } catch (e) {
        if (isCancelError(e)) throw e;
        lastErr = e;
      }
    }
    throw lastErr || new Error('没有可用的站点地址');
  }

  async function fetchManifest(release, base, signal) {
    var url = joinUrl(base, release.manifest.file);
    url += (url.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now();
    var text = await fetchText(url, signal, 'manifest');
    var bytes = utf8Bytes(text);
    if (bytes.length !== release.manifest.size) {
      throw new Error('manifest 大小不符（' + bytes.length + ' != ' + release.manifest.size + '）');
    }
    var hex = await sha256Hex(bytes);
    if (hex !== release.manifest.sha256.toLowerCase()) throw new Error('manifest 校验失败');
    var json = null;
    try { json = JSON.parse(text); } catch (e) { throw new Error('manifest 解析失败'); }
    return validateManifest(json, release.version, APP);
  }

  // ---------------------------------------------------------------------------
  // 更新内容 / 历史版本（站点根 changelog.json，仅展示、失败静默降级）
  // ---------------------------------------------------------------------------

  function normalizeVersionText(v) {
    var s = String(v === null || v === undefined ? '' : v).trim();
    if (s.charAt(0) === 'v' || s.charAt(0) === 'V') s = s.slice(1);
    return parseSemver(s) ? s : '';
  }

  function parseChangelog(changelog) {
    var list = [];
    if (!changelog || typeof changelog !== 'object' || Object.prototype.toString.call(changelog) === '[object Array]') return list;
    var seen = {};
    var keys = Object.keys(changelog);
    for (var i = 0; i < keys.length; i++) {
      var ver = normalizeVersionText(keys[i]);
      if (!ver || seen[ver]) continue;
      seen[ver] = true;
      var entry = changelog[keys[i]];
      list.push({ version: ver, entry: (entry && typeof entry === 'object') ? entry : {} });
    }
    list.sort(function (a, b) { return compareSemver(b.version, a.version); });
    return list;
  }

  // 返回 { inline: [...本次更新展示的版本], history: [...≤ 当前版本的版本], list }
  function selectChangelogView(changelog, opts) {
    opts = opts || {};
    var list = parseChangelog(changelog);
    var cur = normalizeVersionText(opts.current);
    var lat = normalizeVersionText(opts.latest !== undefined && opts.latest !== null ? opts.latest : opts.current);
    var between = [];
    var history = [];
    var inline = [];
    if (cur) {
      for (var i = 0; i < list.length; i++) {
        var v = list[i].version;
        var c = compareSemver(v, cur);
        if (c <= 0) history.push(v);
        if (c > 0 && lat && compareSemver(v, lat) <= 0) between.push(v);
      }
      if (opts.inline === 'between') inline = between.slice();
      else if (opts.inline === 'current') inline = history.length ? [history[0]] : [];
    } else if (list.length && (opts.inline === 'current' || opts.inline === 'between')) {
      // 本机版本无法解析时兜底展示最新一条
      inline = [list[0].version];
    }
    return { inline: inline, history: history, list: list };
  }

  function renderChangelogEntry(version, entry) {
    entry = entry || {};
    var html = '<div class="hot-cl-item">';
    html += '<div class="hot-cl-ver">v' + escHtml(version);
    if (entry.date) html += ' <span class="hot-cl-date">' + escHtml(entry.date) + '</span>';
    html += '</div>';
    var groups = [
      { key: 'new', label: '✨ 新增' },
      { key: 'opt', label: '⚡ 优化' },
      { key: 'fix', label: '🔧 修复' }
    ];
    for (var i = 0; i < groups.length; i++) {
      var items = entry[groups[i].key];
      if (!items) continue;
      if (typeof items === 'string') items = [items];
      if (!items.length) continue;
      html += '<div class="hot-cl-group"><span class="hot-cl-tag hot-cl-tag-' + groups[i].key + '">' + groups[i].label + '</span><ul class="hot-cl-ul">';
      for (var j = 0; j < items.length; j++) html += '<li>' + escHtml(items[j]) + '</li>';
      html += '</ul></div>';
    }
    html += '</div>';
    return html;
  }

  function renderChangelogVersions(versions, list, noNote) {
    if (!versions || !versions.length) return '';
    var map = {};
    var src = list || [];
    for (var i = 0; i < src.length; i++) map[src[i].version] = src[i].entry;
    var html = '';
    if (!noNote && versions.length > 1) html += '<div class="hot-cl-note">本次更新包含以下版本：</div>';
    for (var j = 0; j < versions.length; j++) html += renderChangelogEntry(versions[j], map[versions[j]]);
    return html;
  }

  async function fetchChangelog(base, baseUrls, signal) {
    var primary = ensureTrailingSlash(String(base || ''));
    if (primary && _changelogCache[primary] && Date.now() - _changelogCache[primary].at < CHANGELOG_TTL) {
      return _changelogCache[primary].data;
    }
    var candidates = [primary].concat(baseUrls || []);
    var seen = {};
    for (var i = 0; i < candidates.length; i++) {
      var b = ensureTrailingSlash(String(candidates[i] || ''));
      if (!b || seen[b]) continue;
      seen[b] = true;
      try {
        var url = joinUrl(b, CHANGELOG_PATH) + '?t=' + Date.now();
        // 必须用 no-cache（而非 no-store）：四端 SW 都约定放行页面显式标记 no-cache 的请求，
        // 否则 SW 缓存优先策略会把旧 changelog.json（热更桶/应用桶）当成最新内容返回
        var json = await fetchWithTimeout(url, { cache: 'no-cache' }, CHANGELOG_TIMEOUT, signal, function (res) {
          if (!res || !res.ok) throw new Error('changelog 请求失败: HTTP ' + (res ? res.status : '?'));
          return res.text().then(JSON.parse);
        });
        if (!json || typeof json !== 'object' || Object.prototype.toString.call(json) === '[object Array]') {
          throw new Error('changelog 格式无效');
        }
        _changelogCache[primary || b] = { at: Date.now(), data: json };
        return json;
      } catch (e) {
        if (isCancelError(e)) return null;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Web 适配器（CacheStorage + Service Worker 协作）
  // ---------------------------------------------------------------------------

  function hasCacheStorage() {
    return typeof global.caches !== 'undefined' && global.caches && typeof global.caches.open === 'function';
  }

  function hotCacheName(version) {
    return 'hot-' + APP + '-' + version;
  }

  // 无显式桶名的是旧版元数据；同版本重装交替使用两个桶，不能先删除在用的桶。
  function hotBucket(meta, slot) {
    var version = meta && meta[slot + 'Version'];
    if (!version || meta.app !== APP) return '';
    var name = hotCacheName(version);
    var bucket = meta[slot + 'Cache'];
    if (bucket == null || bucket === name) return name;
    return bucket === name + '-alt' ? bucket : '';
  }

  function originBase() {
    if (global.location && global.location.origin && global.location.origin !== 'null') return global.location.origin + '/';
    return '';
  }

  function assetCacheKey(path) {
    var base = originBase();
    if (base && typeof URL !== 'undefined') {
      try { return new URL(path, base).href; } catch (e) {}
    }
    return path;
  }

  async function readHotMeta(strict) {
    if (!hasCacheStorage()) return null;
    try {
      var cache = await global.caches.open(HOT_META_CACHE);
      var res = await cache.match(HOT_META_KEY);
      if (!res) return null;
      var meta = await res.json();
      return meta && meta.app === APP ? meta : null;
    } catch (e) {
      // 清理或替换缓存时遇到读取异常必须停下，不能把暂时读不到当成没有活动版本。
      if (strict) throw e;
      return null;
    }
  }

  // 首装只认本地已提交的清单和文件，不能把页面版本或从网络取回的清单当成已安装。
  async function cachedManifest(meta, slot, checkFiles) {
    var name = hotBucket(meta, slot);
    if (!name) return null;
    try {
      var cache = await global.caches.open(name);
      var res = await cacheMatchPath(cache, 'hot/manifest.json');
      if (!res) return null;
      var manifest = validateManifest(await res.json(), meta[slot + 'Version'], APP);
      if (checkFiles) {
        // 一次读取键列表即可发现浏览器清理或部分丢失，不必每次启动重读并哈希所有正文。
        var keys = await cache.keys();
        var paths = new Set(keys.map(function (req) { return req.url; }));
        if (!manifest.files.every(function (file) { return paths.has(assetCacheKey(file.path)); })) return null;
      }
      return manifest;
    } catch (e) { return null; }
  }

  async function writeHotMeta(meta) {
    if (!hasCacheStorage()) throw new Error('当前环境不支持 Cache Storage');
    var cache = await global.caches.open(HOT_META_CACHE);
    await cache.put(HOT_META_KEY, new Response(JSON.stringify(meta), {
      headers: { 'Content-Type': 'application/json' }
    }));
  }

  async function cacheMatchPath(cache, path) {
    var candidates = [];
    var abs = assetCacheKey(path);
    if (abs) candidates.push(abs);
    if (path) candidates.push(path);
    if (path && path.charAt(0) === '/') candidates.push(path);
    for (var i = 0; i < candidates.length; i++) {
      try {
        var res = await cache.match(candidates[i]);
        if (res) return res;
      } catch (e) {}
    }
    return null;
  }

  function reloadPage() {
    setTimeout(function () {
      try { global.location.reload(); } catch (e) {}
    }, 60);
  }

  function notifySW(type) {
    try {
      var msg = { type: type };
      var sw = global.navigator && global.navigator.serviceWorker;
      if (!sw) return;
      if (sw.controller) sw.controller.postMessage(msg);
      if (typeof sw.getRegistration === 'function') {
        sw.getRegistration().then(function (reg) {
          if (reg && reg.active && reg.active !== sw.controller) reg.active.postMessage(msg);
          if (reg && reg.waiting) reg.waiting.postMessage(msg);
        }).catch(function () {});
      }
    } catch (e) {}
  }

  // GitHub Raw / 镜像可能把 HTML、脚本和样式统一标成纯文本。SW 原样返回缓存，
  // 因此新下载与本地复用必须在写入时按已校验的资源路径统一类型。
  var ASSET_TYPES = {
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8', json: 'application/json', webmanifest: 'application/manifest+json',
    wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', ico: 'image/x-icon',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
    mp3: 'audio/mpeg', mp4: 'video/mp4', pdf: 'application/pdf'
  };

  function makeBytesResponse(path, bytes, contentType) {
    var ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ASSET_TYPES, ext)) contentType = ASSET_TYPES[ext];
    var body = bytes;
    try {
      if (typeof Blob !== 'undefined' && !(bytes instanceof Blob)) body = new Blob([bytes]);
      return new Response(body, { headers: { 'Content-Type': contentType || 'application/octet-stream' } });
    } catch (e) {
      return new Response(bytes, { headers: { 'Content-Type': contentType || 'application/octet-stream' } });
    }
  }

  function createWebAdapter() {
    var stageBuckets = {};

    return {
      getState: async function () {
        var meta = (await readHotMeta()) || {};
        return {
          app: APP,
          platform: 'web',
          baseVersion: BUILD_VERSION,
          baseLine: BASE_LINE,
          activeVersion: meta.activeVersion || BUILD_VERSION,
          previousVersion: meta.previousVersion || '',
          pendingVersion: meta.pendingVersion || '',
          bootPending: !!meta.bootPending,
          bootAttempts: parseInt(meta.bootAttempts, 10) || 0
        };
      },

      readLocalManifest: async function () {
        return cachedManifest(await readHotMeta(), 'active', false);
      },

      // 暂存期间 SW 只读 activeCache。校验结束后只切指针，避免重装复制中断破坏旧版。
      beginStage: async function (version, opts) {
        if (!hasCacheStorage()) throw new Error('当前环境不支持 Cache Storage');
        var meta = await readHotMeta(true);
        var reserved = ['active', 'pending', 'previous'].map(function (slot) { return hotBucket(meta, slot); });
        var bucket = hotCacheName(version);
        if (reserved.indexOf(bucket) >= 0 || (opts && opts.reinstall && !meta && (await global.caches.keys()).indexOf(bucket) >= 0)) {
          bucket += '-alt';
        }
        if (reserved.indexOf(bucket) >= 0) throw new Error('该版本正在使用，请重启应用后再试');
        stageBuckets[version] = bucket;
        await global.caches.delete(bucket);
        await global.caches.open(bucket);
      },

      copyReuse: async function (version, items, activeVersion, onProgress) {
        if (!hasCacheStorage() || !items || !items.length) return [];
        var meta = (await readHotMeta()) || {};
        var targetName = stageBuckets[version];
        var sourceCaches = [];
        var activeHot = hotBucket(meta, 'active');
        if (activeHot && activeHot !== targetName) sourceCaches.push(activeHot);
        var keys = await global.caches.keys();
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (k === HOT_META_CACHE || k === targetName || sourceCaches.indexOf(k) >= 0) continue;
          if (k.indexOf('hot-' + APP + '-') === 0) continue;
          if (sourceCaches.length >= MAX_BASE_URLS) break;
          sourceCaches.push(k);
        }
        var target = await global.caches.open(targetName);
        var sourceCacheObjs = [];
        for (var c0 = 0; c0 < sourceCaches.length; c0++) {
          try { sourceCacheObjs.push(await global.caches.open(sourceCaches[c0])); } catch (e) {}
        }
        var handled = [];
        var checked = 0;
        await runPool(items, LOCAL_CONCURRENCY, async function (item) {
          var found = null;
          for (var c = 0; c < sourceCacheObjs.length && !found; c++) {
            try {
              var res = await cacheMatchPath(sourceCacheObjs[c], item.path);
              if (!res) continue;
              var buf = await res.arrayBuffer();
              var bytes = new Uint8Array(buf);
              if (bytes.length !== item.size) continue;
              var hex = await sha256Hex(bytes);
              if (hex !== item.sha256) continue;
              var type = res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '';
              found = { bytes: bytes, type: type };
            } catch (e) {}
          }
          if (found) {
            await target.put(assetCacheKey(item.path), makeBytesResponse(item.path, found.bytes, found.type));
            handled.push(item.path);
          }
          if (onProgress) onProgress(++checked, items.length);
        });
        return handled;
      },

      putStageFile: async function (version, item, bytes, contentType) {
        if (!hasCacheStorage()) throw new Error('当前环境不支持 Cache Storage');
        var cache = await global.caches.open(stageBuckets[version] || hotCacheName(version));
        await cache.put(assetCacheKey(item.path), makeBytesResponse(item.path, bytes, contentType));
      },

      commit: async function (version, manifest, opts) {
        if (!hasCacheStorage()) throw new Error('当前环境不支持 Cache Storage');
        var stageName = stageBuckets[version];
        if (!stageName) throw new Error('暂存缓存不存在');
        var stage = await global.caches.open(stageName);
        // 提交前逐文件复核暂存内容，避免写入不完整/损坏的版本（此时尚未触碰正式桶）
        // 本地读/哈希并发执行，按真正校验完成的文件数反馈进度。
        var files = (manifest && manifest.files) || [];
        var verified = 0;
        await runPool(files, LOCAL_CONCURRENCY, async function (f) {
          var staged = await cacheMatchPath(stage, f.path);
          if (!staged) throw new Error('暂存文件缺失: ' + f.path);
          var bytes = new Uint8Array(await staged.arrayBuffer());
          if (bytes.length !== f.size) throw new Error('暂存文件大小不符: ' + f.path);
          var hex = await sha256Hex(bytes);
          if (hex !== String(f.sha256 || '').toLowerCase()) throw new Error('暂存文件校验失败: ' + f.path);
          if (opts && opts.onVerify) opts.onVerify(++verified, files.length);
        });
        await stage.put(assetCacheKey('hot/manifest.json'), new Response(JSON.stringify(manifest), {
          headers: { 'Content-Type': 'application/json' }
        }));
        var meta = (await readHotMeta(true)) || {};
        meta.app = APP;
        meta.baseVersion = BUILD_VERSION;
        meta.baseLine = BASE_LINE;
        meta.activeVersion = meta.activeVersion || '';
        meta.pendingVersion = version;
        meta.pendingCache = stageName;
        meta.pendingAt = Date.now();
        meta.bootPending = !!meta.bootPending;
        await writeHotMeta(meta);
        delete stageBuckets[version];
        notifySW('HOT_META_CHANGED');
      },

      activate: async function (version, opts) {
        var meta = (await readHotMeta(true)) || {};
        var pending = hotBucket(meta, 'pending');
        if (!pending || meta.pendingVersion !== version) throw new Error('待生效版本已改变，请重新检查更新');
        var keepPrevious = meta.activeVersion && meta.activeVersion !== version && !(opts && opts.reinstall);
        meta.previousCache = keepPrevious ? hotBucket(meta, 'active') : '';
        meta.previousVersion = keepPrevious ? meta.activeVersion : '';
        meta.app = APP;
        meta.baseVersion = BUILD_VERSION;
        meta.baseLine = BASE_LINE;
        meta.activeVersion = version;
        meta.activeCache = pending;
        meta.pendingVersion = '';
        meta.pendingCache = '';
        meta.bootPending = !(opts && opts.noReload);
        meta.bootAttempts = 0;
        meta.activeUpdatedAt = Date.now();
        await writeHotMeta(meta);
        notifySW('HOT_META_CHANGED');
        notifySW('SKIP_WAITING');
        if (opts && opts.reinstall) await clearPwaOldCaches(version, opts.full);
        if (meta.bootPending) reloadPage();
        return true;
      },

      markBootOk: async function () {
        var meta = await readHotMeta();
        if (!meta) return;
        if (meta.bootPending || meta.bootAttempts) {
          meta.bootPending = false;
          meta.bootAttempts = 0;
          await writeHotMeta(meta);
          notifySW('HOT_META_CHANGED');
        }
      },

      // PWA 启动失败：重试一次仍失败则回退到上一版本
      markBootFailed: async function () {
        if (!hasCacheStorage()) return false;
        var meta = await readHotMeta();
        if (!meta || !meta.bootPending) return false;
        var attempts = (parseInt(meta.bootAttempts, 10) || 0) + 1;
        if (attempts >= MAX_BOOT_ATTEMPTS) {
          await this.rollback();
          return 'rollback';
        }
        meta.bootAttempts = attempts;
        await writeHotMeta(meta);
        notifySW('HOT_META_CHANGED');
        reloadPage();
        return 'retry';
      },

      rollback: async function () {
        var meta = (await readHotMeta(true)) || {};
        meta.activeCache = hotBucket(meta, 'previous');
        meta.activeVersion = meta.previousVersion || '';
        meta.previousCache = '';
        meta.previousVersion = '';
        meta.pendingCache = '';
        meta.pendingVersion = '';
        meta.bootPending = false;
        meta.bootAttempts = 0;
        await writeHotMeta(meta);
        notifySW('HOT_META_CHANGED');
        reloadPage();
        return true;
      },

      cleanup: async function () {
        if (!hasCacheStorage()) return;
        var meta = (await readHotMeta(true)) || {};
        var keep = {};
        ['active', 'previous', 'pending'].forEach(function (slot) { keep[hotBucket(meta, slot)] = true; });
        // 正在下载/提交的暂存桶也不能当陈旧缓存清理
        for (var sv in stageBuckets) {
          if (Object.prototype.hasOwnProperty.call(stageBuckets, sv)) {
            keep[stageBuckets[sv]] = true;
          }
        }
        var keys = await global.caches.keys();
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (k.indexOf('hot-' + APP + '-') === 0 && !keep[k]) {
            try { await global.caches.delete(k); } catch (e) {}
          }
        }
      },

      discardStage: async function (version) {
        if (!hasCacheStorage()) return;
        var bucket = stageBuckets[version];
        delete stageBuckets[version];
        if (!bucket) return;
        var meta = await readHotMeta(true);
        if (['active', 'pending', 'previous'].some(function (slot) { return hotBucket(meta, slot) === bucket; })) return;
        try { await global.caches.delete(bucket); } catch (e) {}
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 原生适配器（Capacitor HotUpdate 插件）
  // ---------------------------------------------------------------------------

  function getHotPlugin() {
    try {
      var C = global.Capacitor;
      if (!C) return null;
      if (C.Plugins && C.Plugins.HotUpdate) return C.Plugins.HotUpdate;
      if (typeof C.registerPlugin === 'function') return C.registerPlugin('HotUpdate');
    } catch (e) {}
    return null;
  }

  function callPlugin(plugin, method, args) {
    if (!plugin || typeof plugin[method] !== 'function') {
      return Promise.reject(new Error('HotUpdate 插件不可用: ' + method));
    }
    try {
      return Promise.resolve(plugin[method](args || {}));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  function createNativeAdapter(plugin) {
    return {
      getState: function () {
        return callPlugin(plugin, 'getInfo').then(function (info) {
          info = info || {};
          return {
            app: APP,
            platform: 'android',
            baseVersion: info.baseVersion || '',
            baseLine: info.baseLine || baseLineOf(info.baseVersion),
            apkVersionCode: Number(info.apkVersionCode) || 0,
            fromBaseSupported: !!info.fromBaseSupported,
            activeVersion: info.activeVersion || info.baseVersion || BUILD_VERSION,
            previousVersion: info.previousVersion || '',
            pendingVersion: info.pendingVersion || '',
            bootPending: !!info.bootPending
          };
        });
      },

      readLocalManifest: function () {
        return callPlugin(plugin, 'readLocalManifest').then(function (res) {
          var text = res && (res.manifest !== undefined ? res.manifest : res.data);
          if (!text) return null;
          var m = typeof text === 'string' ? JSON.parse(text) : text;
          return validateManifest(m, m && m.version, APP);
        }).catch(function () { return null; });
      },

      // 读取 APK 内置基准包的清单（不读当前生效的热更版本），用于"从基准包重新热更"
      readBaseManifest: function () {
        return callPlugin(plugin, 'readLocalManifest', { base: true }).then(function (res) {
          var text = res && (res.manifest !== undefined ? res.manifest : res.data);
          if (!text) return null;
          var m = typeof text === 'string' ? JSON.parse(text) : text;
          return validateManifest(m, m && m.version, APP);
        }).catch(function () { return null; });
      },

      beginStage: function (version) {
        return callPlugin(plugin, 'beginStage', { version: version });
      },

      copyReuse: function (version, items) {
        return Promise.resolve((items || []).map(function (f) { return f.path; }));
      },

      putStageFile: function (version, item, bytes) {
        return callPlugin(plugin, 'writeStageFile', {
          version: version,
          path: item.path,
          data: bytesToBase64(bytes)
        });
      },

      commit: function (version, manifest, opts) {
        return callPlugin(plugin, 'commit', {
          version: version,
          manifest: JSON.stringify(manifest),
          fromBase: !!(opts && opts.fromBase)
        });
      },

      activate: function (version) {
        return callPlugin(plugin, 'activate', { version: version });
      },

      markBootOk: function () {
        return callPlugin(plugin, 'markBootOk').catch(function () {});
      },

      rollback: function () {
        return callPlugin(plugin, 'rollback');
      },

      cleanup: function () {
        return callPlugin(plugin, 'cleanup').catch(function () {});
      },

      discardStage: function (version) {
        return callPlugin(plugin, 'discardStage', { version: version }).catch(function () {});
      }
    };
  }

  function createAdapter() {
    if (isNativePlatform()) {
      var plugin = getHotPlugin();
      if (plugin) return createNativeAdapter(plugin);
      // 原生环境里如果插件未注册，退回 Web 实现（仍可工作，但无原生持久化）
    }
    return createWebAdapter();
  }

  function getAdapter() {
    if (!adapter) adapter = createAdapter();
    return adapter;
  }

  // ---------------------------------------------------------------------------
  // 自动检查设置（兼容旧键首次迁移）
  // ---------------------------------------------------------------------------

  function getAutoCheckSetting() {
    var v = readLS(LS_AUTO);
    if (v === '0' || v === '1') return v === '1';
    for (var i = 0; i < LEGACY_AUTO_KEYS.length; i++) {
      var legacy = readLS(LEGACY_AUTO_KEYS[i]);
      if (legacy !== null) {
        var legacyDefaultOn = APP === 'sg';
        return legacyDefaultOn ? legacy !== '0' : legacy === '1';
      }
    }
    return AUTO_CHECK_DEFAULT;
  }

  function setAutoCheckSetting(enabled) {
    writeLS(LS_AUTO, enabled ? '1' : '0');
    return !!enabled;
  }

  function clearAutoTimer() {
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
  }

  function scheduleAutoCheck(delay, opts) {
    clearAutoTimer();
    autoTimer = setTimeout(function () {
      autoTimer = null;
      var startup = !!(opts && opts.startupPrompt);
      if (!startup && !getAutoCheckSetting()) return;
      try {
        checkForUpdates(startup ? { manual: false, startupPrompt: true } : { manual: false }).catch(function () {});
      } catch (e) {}
    }, typeof delay === 'number' ? delay : AUTO_DELAY);
  }

  function applyAutoCheckSetting() {
    clearAutoTimer();
    var enabled = getAutoCheckSetting();
    if (enabled && typeof document !== 'undefined') scheduleAutoCheck(AUTO_DELAY);
    return enabled;
  }

  // ---------------------------------------------------------------------------
  // 更新流程
  // ---------------------------------------------------------------------------

  function openBaseUpdate(release) {
    try {
      if (typeof CFG.openBaseUpdate === 'function') {
        if (CFG.openBaseUpdate(release) !== false) return true;
      }
      var AU = global.AppUpdate;
      if (AU) {
        if (isNativePlatform()) {
          if (typeof AU.showCloudflareUpdateDialog === 'function') {
            AU.showCloudflareUpdateDialog({ forceLegacy: true });
            return true;
          }
        } else {
          if (typeof AU.showPwaUpdateDialog === 'function') {
            AU.showPwaUpdateDialog({ forceLegacy: true });
            return true;
          }
          if (typeof AU.showCloudflareUpdateDialog === 'function') {
            AU.showCloudflareUpdateDialog({ forceLegacy: true });
            return true;
          }
        }
      }
    } catch (e) {}
    return false;
  }

  function startDownload(title, initialText) {
    var progress = showProgressOverlay(title, initialText);
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var op = { cancelled: false, committing: false, controller: controller, progress: progress };
    currentOperation = op;
    progress.onCancel(function () {
      if (currentOperation === op) cancel();
    });
    return op;
  }

  function endDownload(op) {
    if (currentOperation === op) currentOperation = null;
    try { op.progress.close(); } catch (e) {}
  }

  // 四端 SW 均放行显式 no-cache 的文件请求，避免被旧缓存拦截。大文件按流更新，
  // 不支持 ReadableStream 的 WebView 仍用 arrayBuffer；任何情况下都要校验后才写入。
  async function downloadFile(base, file, signal, onBytes) {
    var url = joinUrl(base, file.path);
    url += (url.indexOf('?') >= 0 ? '&' : '?') + 'v=' + file.sha256.slice(0, 12);
    // 浏览器禁用 HTTP 缓存时会把 no-cache 改为 reload，显式标记避免 SW 返回旧文件。
    if (!isNativePlatform()) url += '&__hot=1';
    var data = await fetchWithTimeout(url, { cache: 'no-cache' }, FETCH_TIMEOUT_MS, signal, async function (res, resetTimeout) {
      if (!res || !res.ok) throw new Error('下载失败: ' + file.path + '（HTTP ' + (res ? res.status : '?') + '）');
      var bytes;
      if (onBytes && res.body && typeof res.body.getReader === 'function') {
        var reader = res.body.getReader();
        bytes = new Uint8Array(file.size);
        var received = 0;
        while (true) {
          var part = await reader.read();
          if (part.done) break;
          resetTimeout();
          if (received + part.value.length > file.size) {
            reader.cancel().catch(function () {});
            throw new Error('文件大小不符: ' + file.path);
          }
          bytes.set(part.value, received);
          received += part.value.length;
          onBytes(received);
        }
        if (received !== file.size) throw new Error('文件大小不符: ' + file.path);
      } else {
        bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length !== file.size) throw new Error('文件大小不符: ' + file.path);
      }
      return { bytes: bytes, type: (res.headers && res.headers.get && res.headers.get('content-type')) || 'application/octet-stream' };
    });
    if (await sha256Hex(data.bytes) !== file.sha256) throw new Error('文件校验失败: ' + file.path);
    return data;
  }

  // 同一站点的多个窗口不能同时重建或清理同一个版本桶。旧浏览器仍由页内 activeTask 互斥。
  function withCacheLock(work) {
    var locks = global.navigator && global.navigator.locks;
    if (!isNativePlatform() && locks && typeof locks.request === 'function') {
      return locks.request('hot-cache-' + APP, work);
    }
    return work();
  }

  async function performUpdate(base, release, manifest, diff, state, opts) {
    return withCacheLock(function () { return writeUpdate(base, release, manifest, diff, state, opts || {}); });
  }

  async function writeUpdate(base, release, manifest, diff, state, opts) {
    var ap = getAdapter();
    var op = opts.installOperation || startDownload(opts.progressTitle || ('正在更新到 v' + release.version), '准备下载…');
    var progress = op.progress;
    var signal = op.controller && op.controller.signal;
    var web = !isNativePlatform();

    try {
      for (var attempt = 0; attempt < 2; attempt++) {
        await ap.beginStage(release.version, { reinstall: !!opts.reinstall });
        if (op.cancelled) throw makeCancelError();

        var handled = [];
        var downloadStart = 0;
        if (attempt === 0 && diff.reused.length && typeof ap.copyReuse === 'function') {
          handled = await ap.copyReuse(release.version, diff.reused, state.activeVersion, function (done, total) {
            if (op.cancelled) throw makeCancelError();
            // 增量包可能只下载一两个文件，先给本地复用阶段预留进度。
            downloadStart = 10 * done / total;
            progress.update('正在复用本地资源 ' + done + '/' + total, downloadStart);
          });
          if (!Array.isArray(handled)) handled = [];
        }

        var handledSet = {};
        for (var i = 0; i < handled.length; i++) handledSet[handled[i]] = true;

        var toDownload;
        if (attempt === 0) {
          toDownload = diff.changed.slice();
          for (var j = 0; j < diff.reused.length; j++) {
            if (!handledSet[diff.reused[j].path]) toDownload.push(diff.reused[j]);
          }
        } else {
          toDownload = manifest.files.slice();
        }
        var totalBytes = 0;
        for (var t = 0; t < toDownload.length; t++) totalBytes += toDownload[t].size || 0;
        var downloaded = 0;
        var completed = 0;
        var totalCount = toDownload.length;
        var dlStartedAt = Date.now();
        var lastPaint = 0;
        var downloadEnd = web ? 95 : 99;

        var renderDownload = function (force) {
          var now = Date.now();
          if (op.cancelled || (!force && now - lastPaint < 80)) return;
          lastPaint = now;
          var fraction = totalBytes ? downloaded / totalBytes : completed / totalCount;
          var speed = Math.round(downloaded / Math.max(0.2, (now - dlStartedAt) / 1000));
          progress.update((attempt ? '正在重新下载 ' : '正在下载 ') + completed + '/' + totalCount,
            downloadStart + fraction * (downloadEnd - downloadStart),
            formatBytes(downloaded) + ' / ' + formatBytes(totalBytes) + ' · ' + formatBytes(speed) + '/s');
        };
        if (totalCount) renderDownload(true);
        await runPool(toDownload, CONCURRENCY, async function (file) {
          var counted = 0;
          function received(n) {
            // 同一文件重试时，重复收到的字节既不重复累加，也不让进度倒退。
            if (n <= counted || op.cancelled) return;
            downloaded += n - counted;
            counted = n;
            renderDownload(false);
          }
          var data;
          for (var retry = 0; ; retry++) {
            if (op.cancelled) throw makeCancelError();
            try {
              data = await downloadFile(base, file, signal, web ? received : null);
              break;
            } catch (e) {
              if (!web || retry || op.cancelled || isCancelError(e)) throw e;
              progress.update('下载中断，正在重试：' + file.path);
            }
          }
          if (op.cancelled) throw makeCancelError();
          await ap.putStageFile(release.version, file, data.bytes, data.type);
          downloaded += data.bytes.length - counted;
          completed++;
          renderDownload(true);
        });
        if (op.cancelled) throw makeCancelError();

        op.committing = true;
        progress.setCancellable(false);
        progress.update(web ? '正在校验离线资源…' : '正在提交更新…', downloadEnd);
        try {
          await ap.commit(release.version, manifest, {
            fromBase: !!opts.fromBase, reinstall: !!opts.reinstall,
            onVerify: function (done, total) {
              progress.update('正在校验离线资源 ' + done + '/' + total, downloadEnd + 4 * done / total);
            }
          });
          if (!opts.installOperation) {
            progress.update('更新已就绪', 100);
            if (web && typeof document !== 'undefined') await new Promise(function (resolve) { setTimeout(resolve, 300); });
          }
          return { status: 'done' };
        } catch (commitErr) {
          op.committing = false;
          progress.setCancellable(true);
          if (op.cancelled || isCancelError(commitErr)) throw commitErr;
          if (attempt === 0 && commitErr && commitErr.name !== 'QuotaExceededError') {
            try { await ap.discardStage(release.version); } catch (e2) {}
            progress.update('提交校验失败，正在重新下载全部文件…', 0);
            continue;
          }
          throw commitErr;
        }
      }
      throw new Error('更新重试次数已用尽');
    } catch (e) {
      try { await ap.discardStage(release.version); } catch (e2) {}
      if (op.cancelled || isCancelError(e)) return { status: 'cancelled' };
      if (e && e.name === 'QuotaExceededError') return { status: 'error', error: '可用存储空间不足，请释放一些空间后重试。' };
      return { status: 'error', error: e && e.message ? e.message : String(e) };
    } finally {
      if (!opts.installOperation) endDownload(op);
    }
  }

  function showCheckingDialog(title) {
    var prefix = detectDialogPrefix();
    var cls = dialogClassNames(prefix);
    if (typeof document === 'undefined' && !getDialogHost()) {
      return { close: function () {}, isOpen: function () { return false; } };
    }
    var html = '<div class="' + cls.dialog + '" role="dialog" aria-modal="true" data-hot-checking="1" style="position:relative;">' +
      '<button class="hot-dialog-x" data-hot="close" type="button" aria-label="关闭">×</button>' +
      '<div class="' + cls.title + '">' + escHtml(title || '检查更新') + '</div>' +
      '<div class="' + cls.desc + '">正在检查更新…</div>' +
      '<div class="' + cls.actions + '"><button class="' + cls.confirm + ' hot-dialog-ok" data-hot="close" type="button">知道了</button></div>' +
      '</div>';
    var closed = false;
    var closeHandler = null;
    var overlay = openDialogHtml(html, {
      onClose: function () {
        closed = true;
        var h = closeHandler;
        closeHandler = null;
        if (h) { try { h(); } catch (e) {} }
      }
    }, prefix);
    setupDialogDevHooks(overlay, prefix);
    var checkClick = function (e) {
      var btn = findAction(e.target);
      if (btn && btn.getAttribute('data-hot') === 'close') {
        if (closed) return;
        closed = true;
        try { overlay.close(); } catch (e2) {}
      }
    };
    overlay.mask.addEventListener('click', checkClick);
    return {
      isOpen: function () { return !closed; },
      // 检查结果直接复用当前弹框：同一个遮罩/宿主弹框原地换内容，不关闭重开（无闪烁、无 history 抖动）
      reuse: function (o) {
        if (closed) return showActionDialog(o);
        try { overlay.mask.removeEventListener('click', checkClick); } catch (e) {}
        return mountActionDialog(o, overlay, prefix, function (fn) { closeHandler = fn; });
      },
      close: function () {
        if (closed) return;
        closed = true;
        try { overlay.close(); } catch (e) {}
      },
      waitClosed: function () {
        var mask = overlay.mask;
        return new Promise(function (resolve) {
          var done = false;
          var popSeen = false;
          var closedAt = Date.now();
          function finish() {
            if (done) return;
            done = true;
            try { global.removeEventListener('popstate', onPop); } catch (e) {}
            resolve();
          }
          function onPop() { popSeen = true; check(); }
          try { global.addEventListener('popstate', onPop); } catch (e) {}
          function check() {
            if (done) return;
            var gone = !mask || !mask.isConnected;
            var elapsed = Date.now() - closedAt;
            // 宿主关闭弹窗会触发 history.back（popstate 异步落地）：必须等它落地后再开下一个弹窗，
            // 否则紧接着的 pushState 会被排队的 back() 冲掉，导致返回键/关闭时页面跳转或刷新
            if (gone && (popSeen || elapsed >= 150)) { finish(); return; }
            if (elapsed >= 600) { finish(); return; }
            setTimeout(check, 20);
          }
          check();
        });
      }
    };
  }

  function showUpdateToast(version) {
    if (typeof document === 'undefined') return;
    try {
      if (document.getElementById('bkUpdateToast') || document.getElementById('cxUpdateToast') || document.getElementById('hotUpdateToast')) return;
      var prefix = detectDialogPrefix();
      var tp = prefix === 'bk' ? 'bk-update-toast' : (prefix === 'cx' ? 'cx-update-toast' : 'hot-toast');
      var id = prefix === 'bk' ? 'bkUpdateToast' : (prefix === 'cx' ? 'cxUpdateToast' : 'hotUpdateToast');
      ensureStyles();
      var toast = document.createElement('div');
      toast.id = id;
      toast.className = tp;
      toast.innerHTML =
        '<span class="' + tp + '-text">🆕 发现新版本 v' + escHtml(version) + '</span>' +
        '<button class="' + tp + '-action" type="button">查看详情</button>' +
        '<button class="' + tp + '-close" type="button" aria-label="关闭">×</button>';
      document.body.appendChild(toast);
      var removed = false;
      var timer = null;
      function dismiss() {
        if (removed) return;
        removed = true;
        if (timer) { clearTimeout(timer); timer = null; }
        toast.style.transition = 'opacity .3s, transform .3s';
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(-100%)';
        setTimeout(function () { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 350);
      }
      timer = setTimeout(dismiss, 5000);
      var closeBtn = toast.querySelector('.' + tp + '-close');
      if (closeBtn) closeBtn.addEventListener('click', dismiss);
      var actionBtn = toast.querySelector('.' + tp + '-action');
      if (actionBtn) actionBtn.addEventListener('click', function () {
        dismiss();
        checkForUpdates({ manual: true }).catch(function () {});
      });
      toast.addEventListener('click', function (e) { try { e.stopPropagation(); } catch (e2) {} });
    } catch (e) {}
  }

  function hideUpdateToast() {
    if (typeof document === 'undefined') return;
    try {
      ['bkUpdateToast', 'cxUpdateToast', 'hotUpdateToast'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      });
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // 开发版通道（GitHub 打包开发版：热更 + 安装包）
  // 入口：检查更新弹框标题连点 10 下解锁“开发者选项”区；不参与自动检查与正式通道判定
  // ---------------------------------------------------------------------------

  var devTapState = { count: 0, lastAt: 0, timer: null };
  var devFlowDepth = 0;

  function dedupeUrls(list) {
    var seen = {};
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var u = String(list[i] || '');
      if (!u || seen[u]) continue;
      seen[u] = true;
      out.push(u);
    }
    return out;
  }

  function getGithubMirrors() {
    var out = [];
    try {
      var a = global.CX_SERVERS && global.CX_SERVERS.githubMirrors;
      var b = global.BK_SERVERS && global.BK_SERVERS.githubMirrors;
      var src = (a && a.length) ? a : (b || []);
      for (var i = 0; i < src.length; i++) {
        var m = ensureTrailingSlash(src[i]);
        if (m) out.push(m);
      }
    } catch (e) {}
    return out;
  }

  // devCfg 的 RC4 加密口令：必须与 scripts/dev_channel.py 的 DEV_CFG_KEY 保持一致
  var DEV_CFG_KEY = 'tg-dev-cfg-20261228-k9';

  function decodeBase64Bytes(b64) {
    try {
      var bin = (typeof global.atob === 'function') ? global.atob(String(b64)) : '';
      if (!bin) return null;
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    } catch (e) { return null; }
  }

  function bytesToText(bytes) {
    try {
      if (!bytes || !bytes.length) return '';
      if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
      var bin = '';
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return decodeURIComponent(escape(bin));
    } catch (e) { return ''; }
  }

  function decodeBase64Text(b64) {
    return bytesToText(decodeBase64Bytes(b64));
  }

  function rc4Bytes(data, key) {
    var bytes = (data instanceof Uint8Array) ? data : new Uint8Array(data || []);
    var keyBytes = (key instanceof Uint8Array) ? key : utf8Bytes(String(key || ''));
    if (!keyBytes.length) return new Uint8Array(0);
    var s = new Uint8Array(256);
    for (var i = 0; i < 256; i++) s[i] = i;
    var j = 0;
    for (var k = 0; k < 256; k++) {
      j = (j + s[k] + keyBytes[k % keyBytes.length]) & 255;
      var tmp = s[k]; s[k] = s[j]; s[j] = tmp;
    }
    var out = new Uint8Array(bytes.length);
    var a = 0; j = 0;
    for (var n = 0; n < bytes.length; n++) {
      a = (a + 1) & 255;
      j = (j + s[a]) & 255;
      var t = s[a]; s[a] = s[j]; s[j] = t;
      out[n] = bytes[n] ^ s[(s[a] + s[j]) & 255];
    }
    return out;
  }

  // 开发版地址集合由构建期加密后写入 remote-config：CX_SERVERS.devCfg / BK_SERVERS.devCfg
  // 新格式：BASE64(RC4(JSON, DEV_CFG_KEY))；兼容历史明文 JSON 与未加密 BASE64(JSON)
  function decodeDevCfgString(raw) {
    var text = String(raw || '').trim();
    if (!text) return '';
    if (text.charAt(0) === '{') return text;
    var bytes = decodeBase64Bytes(text);
    if (!bytes) return '';
    var dec = bytesToText(rc4Bytes(bytes, utf8Bytes(DEV_CFG_KEY)));
    if (dec && dec.charAt(0) === '{') return dec;
    var plain = bytesToText(bytes);
    if (plain && plain.charAt(0) === '{') return plain;
    return '';
  }

  function readInjectedDevConfig() {
    try {
      var holders = [global.CX_SERVERS, global.BK_SERVERS];
      for (var i = 0; i < holders.length; i++) {
        var h = holders[i];
        if (!h || typeof h !== 'object' || typeof h.devCfg !== 'string' || !h.devCfg) continue;
        var text = decodeDevCfgString(h.devCfg);
        if (!text) continue;
        var obj = JSON.parse(text);
        if (obj && typeof obj === 'object') return obj;
      }
    } catch (e) {}
    return null;
  }

  function devChannelConfig() {
    var override = (CFG.dev && typeof CFG.dev === 'object') ? CFG.dev : {};
    var injected = readInjectedDevConfig() || {};
    var repo = String(override.repo || injected.repo || '');
    var branch = String(override.branch || injected.branch || 'dev-site');
    var tag = String(override.tag || injected.tag || 'dev');
    var apkName = String(override.apk || injected.apk || '');
    var mirrors = [];
    if (Array.isArray(override.mirrors)) mirrors = override.mirrors.slice();
    else if (Array.isArray(injected.mirrors)) mirrors = injected.mirrors.slice();
    else mirrors = getGithubMirrors();
    var hotBaseUrls = [];
    var apkMetaUrls = [];
    var apkUrls = [];
    var hotSource = (Array.isArray(override.hotBaseUrls) && override.hotBaseUrls.length) ? override.hotBaseUrls
      : (Array.isArray(injected.hotBaseUrls) ? injected.hotBaseUrls : []);
    var metaSource = (Array.isArray(override.apkMetaUrls) && override.apkMetaUrls.length) ? override.apkMetaUrls
      : (Array.isArray(injected.apkMetaUrls) ? injected.apkMetaUrls : []);
    var apkSource = (Array.isArray(override.apkUrls) && override.apkUrls.length) ? override.apkUrls
      : (Array.isArray(injected.apkUrls) ? injected.apkUrls : []);
    for (var a = 0; a < hotSource.length; a++) { var hu = ensureTrailingSlash(hotSource[a]); if (hu) hotBaseUrls.push(hu); }
    for (var b = 0; b < metaSource.length; b++) { var mu = String(metaSource[b] || ''); if (mu) apkMetaUrls.push(mu); }
    for (var c = 0; c < apkSource.length; c++) { var au = String(apkSource[c] || ''); if (au) apkUrls.push(au); }
    if (override.apkUrl) apkUrls = [String(override.apkUrl)].concat(apkUrls);
    if (!apkUrls.length && injected.apkUrl) apkUrls = [String(injected.apkUrl)];
    // 地址不再在客户端拼装：全部来自 remote-config 的加密 devCfg（或 __CX_HOT__.dev 显式提供的完整 URL 列表）
    hotBaseUrls = dedupeUrls(hotBaseUrls);
    apkMetaUrls = dedupeUrls(apkMetaUrls);
    apkUrls = dedupeUrls(apkUrls);
    if (!hotBaseUrls.length && !apkUrls.length) return null;
    return {
      repo: repo,
      branch: branch,
      tag: tag,
      apkName: apkName,
      mirrors: mirrors,
      hotBaseUrls: hotBaseUrls,
      apkMetaUrls: apkMetaUrls,
      apkUrls: apkUrls,
      apkUrl: apkUrls[0] || ''
    };
  }

  function validateDevRelease(rel) {
    if (rel.channel !== 'dev') throw new Error('不是开发版清单（缺少 channel:dev）');
    if (typeof rel.buildId !== 'number' || !isFinite(rel.buildId) || rel.buildId <= 0 || Math.floor(rel.buildId) !== rel.buildId) {
      throw new Error('开发版 release.json buildId 无效');
    }
    if (typeof rel.commit !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(rel.commit)) {
      throw new Error('开发版 release.json commit 无效');
    }
    if (!isDevVersionLabel(rel.version) || baseLineOf(rel.version) !== rel.baseLine) {
      throw new Error('开发版 release.json 版本与 baseLine 不一致');
    }
    return rel;
  }

  async function fetchDevRelease(signal, opts) {
    opts = opts || {};
    var cfg = opts.cfg || devChannelConfig();
    if (!cfg || !cfg.hotBaseUrls.length) throw new Error('开发通道未配置');
    var lastErr = null;
    for (var i = 0; i < cfg.hotBaseUrls.length; i++) {
      var base = cfg.hotBaseUrls[i];
      try {
        var url = joinUrl(base, DEV_RELEASE_PATH) + '?t=' + Date.now();
        var text = await fetchText(url, signal, '开发版 release.json');
        var json = null;
        try { json = JSON.parse(text); } catch (e) { throw new Error('开发版 release.json 解析失败'); }
        validateRelease(json, APP);
        validateDevRelease(json);
        return { release: json, base: base };
      } catch (e) {
        if (isCancelError(e)) throw e;
        lastErr = e;
      }
    }
    throw lastErr || new Error('没有可用的开发版地址');
  }

  function validateDevApkMeta(meta) {
    if (!meta || typeof meta !== 'object') throw new Error('dev-apk.json 格式无效');
    if (meta.schema !== 1) throw new Error('dev-apk.json schema 不支持: ' + meta.schema);
    if (meta.app !== APP) throw new Error('dev-apk.json app 不匹配: ' + meta.app);
    if (meta.channel !== 'dev') throw new Error('dev-apk.json channel 无效');
    if (!parseSemver(meta.version)) throw new Error('dev-apk.json version 无效: ' + meta.version);
    if (typeof meta.versionCode !== 'number' || !isFinite(meta.versionCode) || meta.versionCode <= 0 || Math.floor(meta.versionCode) !== meta.versionCode) {
      throw new Error('dev-apk.json versionCode 无效');
    }
    if (typeof meta.baseLine !== 'string' || !/^\d+\.\d+$/.test(meta.baseLine)) throw new Error('dev-apk.json baseLine 无效');
    var v = parseSemver(meta.version);
    if (!isDevVersionLabel(meta.version) || baseLineOf(meta.version) !== meta.baseLine ||
        v.patch > 9999 || meta.versionCode > 2100000000 || v.major * 1000000 + v.minor * 10000 + v.patch !== meta.versionCode) {
      throw new Error('dev-apk.json 版本、基线与安装包版本号不一致');
    }
    if (typeof meta.buildId !== 'number' || !isFinite(meta.buildId) || meta.buildId <= 0 || Math.floor(meta.buildId) !== meta.buildId) {
      throw new Error('dev-apk.json buildId 无效');
    }
    if (typeof meta.commit !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(meta.commit)) throw new Error('dev-apk.json commit 无效');
    if (!Number.isSafeInteger(meta.size) || meta.size <= 0) throw new Error('dev-apk.json size 无效');
    if (typeof meta.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(meta.sha256)) throw new Error('dev-apk.json sha256 无效');
    if (meta.file !== undefined && meta.file !== null) {
      if (typeof meta.file !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.apk$/i.test(meta.file)) throw new Error('dev-apk.json file 无效');
    }
    return meta;
  }

  async function fetchDevApkMeta(signal) {
    var cfg = devChannelConfig();
    if (!cfg || !cfg.apkMetaUrls.length) throw new Error('开发通道未配置安装包地址');
    var lastErr = null;
    for (var i = 0; i < cfg.apkMetaUrls.length; i++) {
      var raw = cfg.apkMetaUrls[i];
      try {
        var url = raw + (raw.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now();
        var text = await fetchText(url, signal, 'dev-apk.json');
        var json = null;
        try { json = JSON.parse(text); } catch (e) { throw new Error('dev-apk.json 解析失败'); }
        validateDevApkMeta(json);
        if (json.file && json.file !== cfg.apkName) throw new Error('dev-apk.json 与配置的安装包文件名不匹配');
        return { meta: json, url: raw };
      } catch (e) {
        if (isCancelError(e)) throw e;
        lastErr = e;
      }
    }
    throw lastErr || new Error('没有可用的开发版安装包地址');
  }

  function isDevUnlocked() { return readLS(LS_DEV_UNLOCKED) === '1'; }

  function setDevUnlocked(on) {
    writeLS(LS_DEV_UNLOCKED, on ? '1' : '0');
    return !!on;
  }

  function getDevInstalled() {
    var raw = readLS(LS_DEV_INSTALLED);
    if (!raw) return null;
    try {
      var o = JSON.parse(raw);
      return (o && typeof o === 'object' && typeof o.version === 'string' && o.version) ? o : null;
    } catch (e) { return null; }
  }

  function setDevInstalled(info) {
    if (!info || !info.version) { clearDevInstalled(); return; }
    try { writeLS(LS_DEV_INSTALLED, JSON.stringify(info)); } catch (e) {}
  }

  function clearDevInstalled() { removeLS(LS_DEV_INSTALLED); }

  function reconcileDevInstalled(state) {
    if (!state) return null;
    var inst = getDevInstalled();
    if (!inst) return null;
    var active = state && state.activeVersion ? String(state.activeVersion) : '';
    var pending = state && state.pendingVersion ? String(state.pendingVersion) : '';
    if (active === inst.version) return inst;
    // 兼容旧版在“稍后重启”前保存的记录，但不能把待生效版本当成当前版本。
    if (pending !== inst.version) clearDevInstalled();
    return null;
  }

  function isDevVersionLabel(v) {
    return typeof v === 'string' && /-dev(?:[.\-+]|$)/.test(v);
  }

  function formatDevTime(iso) {
    var t = new Date(String(iso || ''));
    if (!isFinite(t.getTime())) return '';
    function pad(n) { return ('0' + n).slice(-2); }
    return pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + ' ' + pad(t.getHours()) + ':' + pad(t.getMinutes());
  }

  async function getInstalledApkInfo(state) {
    var hi = state && state.platform === 'android' ? state : null;
    if (!hi) {
      try { hi = await callPlugin(getHotPlugin(), 'getInfo'); } catch (e) {}
    }
    var version = (hi && hi.baseVersion) || '';
    var code = Number(hi && hi.apkVersionCode);
    if (!Number.isSafeInteger(code) || code <= 0 || !version) {
      try {
        var ai = await global.Capacitor.Plugins.App.getInfo();
        version = version || ai.version || '';
        if (!Number.isSafeInteger(code) || code <= 0) code = Number(ai.build);
      } catch (e) {}
    }
    if (!Number.isSafeInteger(code) || code <= 0) code = 0;
    return { version: version, versionCode: code, isDev: isDevVersionLabel(version) };
  }

  function apkEligibility(meta, inst) {
    if (!inst || !inst.versionCode) return 'unknown';
    if (meta.versionCode > inst.versionCode) return 'install';
    if (meta.versionCode === inst.versionCode && inst.isDev && meta.version === inst.version) return 'reinstall';
    return 'blocked';
  }

  // ── 隐藏入口：检查更新弹框标题连点 10 下（连续间隔 ≤ 800ms） ──

  function bindDevTitleTap(titleEl, mask, prefix) {
    if (!titleEl || typeof titleEl.addEventListener !== 'function') return;
    if (titleEl.__hotDevTapBound) return;
    titleEl.__hotDevTapBound = true;
    try { if (titleEl.classList && titleEl.classList.add) titleEl.classList.add('hot-dev-tap-target'); } catch (e) {}
    titleEl.addEventListener('click', function () {
      var now = Date.now();
      if (devTapState.lastAt && (now - devTapState.lastAt) > DEV_TAP_GAP_MS) devTapState.count = 0;
      devTapState.count += 1;
      devTapState.lastAt = now;
      if (devTapState.timer) clearTimeout(devTapState.timer);
      devTapState.timer = setTimeout(function () {
        devTapState.count = 0;
        devTapState.lastAt = 0;
        devTapState.timer = null;
      }, DEV_TAP_GAP_MS + 40);
      if (devTapState.count < DEV_TAP_COUNT) return;
      devTapState.count = 0;
      devTapState.lastAt = 0;
      if (devTapState.timer) { clearTimeout(devTapState.timer); devTapState.timer = null; }
      var turningOn = !isDevUnlocked();
      setDevUnlocked(turningOn);
      try {
        if (global.navigator && typeof global.navigator.vibrate === 'function') global.navigator.vibrate(15);
      } catch (e) {}
      if (turningOn) {
        if (mask) renderDevZone(mask, prefix);
      } else {
        removeDevZones();
      }
    });
  }

  function setupDialogDevHooks(overlay, prefix, o) {
    if (!overlay || !overlay.mask || typeof overlay.mask.querySelector !== 'function') return;
    if (devFlowDepth > 0 || (o && o.hideDevZone)) return;
    prefix = prefix || detectDialogPrefix();
    var cls = dialogClassNames(prefix);
    overlay.mask._hotStableRelease = o && o.stableRelease;
    var titleEl = overlay.mask.querySelector('.' + cls.title);
    if (titleEl) bindDevTitleTap(titleEl, overlay.mask, prefix);
    if (isDevUnlocked()) renderDevZone(overlay.mask, prefix);
  }

  function devDialogRoot(mask, prefix) {
    if (!mask || typeof mask.querySelector !== 'function') return null;
    var cls = dialogClassNames(prefix || detectDialogPrefix());
    return mask.querySelector('.' + cls.dialog);
  }

  function stopDevRequests(root) {
    var zone = root && root.querySelector && root.querySelector('.hot-dev-zone');
    var data = zone && zone._hotDevData;
    if (!data) return;
    zone._hotDevData = null;
    if (data.ctrl) data.ctrl.abort();
  }

  function removeDevZones() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    var list = document.querySelectorAll('.hot-dev-zone');
    for (var i = 0; i < list.length; i++) {
      stopDevRequests(list[i].parentNode);
      list[i].remove();
    }
  }

  function devZoneHtml(checking, expanded) {
    function card(key, title) {
      return '<div class="hot-dev-card"><div class="hot-dev-row"><strong>' + title + '</strong>' +
        '<span class="hot-dev-version" data-dev-line="' + key + '"></span></div>' +
        '<div class="hot-dev-meta" data-dev-meta="' + key + '"></div>' +
        '<div class="hot-dev-row"><span class="hot-dev-note" role="status" data-dev-status="' + key + '"></span>' +
        '<button class="hot-dev-btn" data-dev="' + key + '" type="button" disabled>检查中…</button></div></div>';
    }
    return '<div class="hot-dev-head"><button type="button" data-dev="toggle" aria-expanded="' + expanded + '">开发者选项</button>' +
      '<button type="button" data-dev="refresh"' + (checking ? ' disabled' : '') + '>刷新</button></div>' +
      '<div class="hot-dev-body"' + (expanded ? '' : ' hidden') + '>' +
      '<div data-dev-line="state">' + (checking ? '检查更新完成后可用' : '正在读取本机版本…') + '</div>' +
      '<div data-dev-line="base"></div><div data-dev-line="pending"></div>' +
      '<div class="hot-dev-cards"' + (checking ? ' hidden' : '') + '>' + card('hot', '开发热更') +
      (isNativePlatform() ? card('apk', '开发安装包') : '') + '</div>' +
      '<div class="hot-dev-actions">' +
      '<button data-dev="restore" type="button" hidden>恢复正式版内容</button>' +
      '<button data-dev="hide" type="button">隐藏开发选项</button></div></div>';
  }

  function setDevLine(zone, key, text) {
    zone.querySelector('[data-dev-line="' + key + '"]').textContent = text;
  }

  function shortVersion(version) {
    return 'v' + String(version).replace(/-dev\.(\d+)\..*$/, ' · #$1');
  }

  function sameSource(state, rel) {
    // 只与正在执行的构建比较；不能把远端最新正式版的提交号当成本机来源。
    if (!state || state.activeVersion !== BUILD_VERSION) return false;
    var commit = String(CFG.commit || CFG.devCommit || '').toLowerCase();
    var remote = rel.commit.toLowerCase();
    return /^[0-9a-f]{7,40}$/.test(commit) && (remote.indexOf(commit) === 0 || commit.indexOf(remote) === 0);
  }

  function devHotEligibility(state, rel) {
    if (!state) return 'unknown';
    if (!compatibleHotRelease(state, rel)) return 'mismatch';
    if (compatiblePending(state) && state.pendingVersion === rel.version) return 'restart';
    if (state.activeVersion === rel.version) return 'reinstall';
    if (isDevVersionLabel(state.activeVersion) && compareSemver(rel.version, state.activeVersion) <= 0) return 'blocked';
    return 'install';
  }

  function paintDevCard(zone, key, data) {
    var btn = zone.querySelector('[data-dev="' + key + '"]');
    var status = zone.querySelector('[data-dev-status="' + key + '"]');
    var meta = zone.querySelector('[data-dev-meta="' + key + '"]');
    function action(note, label, enabled) {
      status.textContent = note;
      btn.textContent = label;
      btn.disabled = !enabled;
    }
    var result = data[key];
    var item = result && (result.release || result.meta);
    var state = data.state;
    var pending = key === 'hot' && compatiblePending(state) && isDevVersionLabel(state.pendingVersion);
    meta.textContent = '';
    setDevLine(zone, key, item ? shortVersion(item.version) : '');
    if (item) {
      var parts = [item.commit.slice(0, 8), formatDevTime(item.builtAt)];
      if (key === 'apk') parts.push(formatBytes(item.size));
      parts.forEach(function (text) {
        if (!text) return;
        var span = document.createElement('span');
        span.textContent = text;
        meta.appendChild(span);
      });
    }
    if (pending) {
      if (!item || item.version !== state.pendingVersion) {
        setDevLine(zone, key, shortVersion(state.pendingVersion));
        meta.textContent = '';
      }
      return action('已下载，等待重启', '立即重启', true);
    }
    if (result && result.error) {
      return action(/HTTP 404/.test(result.error) ? '尚未构建' : '获取失败，请刷新重试', '不可用');
    }
    if (!item || state === undefined) return action('正在检查…', '请稍候');
    if (key === 'apk') {
      if (data.inst === undefined) return action('读取本机安装包…', '请稍候');
      var apk = apkEligibility(item, data.inst);
      if (apk === 'unknown') return action('无法读取版本号，请刷新', '无法安装');
      if (apk === 'blocked') return action(item.versionCode < data.inst.versionCode ? '低于本机版本，不可降级' : '版本号相同，不可覆盖', '不可安装');
      if (apk === 'reinstall') return action('已安装此版本', '重新安装', true);
      return action('将替换本机安装包', '下载安装', true);
    }
    var hot = devHotEligibility(state, item);
    if (hot === 'unknown') return action('无法读取本机版本，请刷新', '不可用');
    if (hot === 'mismatch') return action(isBelowMinBase(state, item) ? '需要 ' + item.minBase + ' 或更高基线' : '需匹配 ' + item.baseLine + ' 系列安装包', '不兼容');
    if (hot === 'blocked') return action('本机已运行更新的开发版', '不可降级');
    if (hot === 'reinstall') return action('正在运行此版本', '重新下载', !isNativePlatform() || state.fromBaseSupported);
    if (sameSource(state, item)) return action('与当前版本源码相同', '切换开发版', true);
    return action('仅更新应用内容', '立即热更', true);
  }

  function refreshDevZone(zone, mask) {
    stopDevRequests(mask);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var data = zone._hotDevData = { ctrl: ctrl };
    var native = isNativePlatform();
    function current() { return zone.isConnected !== false && zone._hotDevData === data; }
    function load(key, request) {
      paintDevCard(zone, key, data);
      request.catch(function (e) { return { error: String(e) }; }).then(function (r) {
        if (!current()) return;
        data[key] = r;
        paintDevCard(zone, key, data);
      });
    }
    // 两路独立展示；关闭、隐藏或刷新时中止上一轮，迟到的回调不能覆盖新结果。
    load('hot', fetchDevRelease(ctrl && ctrl.signal));
    if (native) load('apk', fetchDevApkMeta(ctrl && ctrl.signal));
    var restore = zone.querySelector('[data-dev="restore"]');
    restore.hidden = true;
    getAdapter().getState().catch(function () { return null; }).then(function (state) {
      if (!current()) return;
      data.state = state;
      reconcileDevInstalled(state);
      var active = state && state.activeVersion;
      var dev = isDevVersionLabel(active);
      setDevLine(zone, 'state', active ? '当前运行：' + (dev ? '开发版 ' : '正式版 ') + shortVersion(active) : '本机版本读取失败');
      setDevLine(zone, 'pending', compatiblePending(state) ? '待重启：' + shortVersion(state.pendingVersion) : '');
      restore.hidden = !dev;
      restore.disabled = native && (!state || !state.fromBaseSupported ||
        (mask._hotStableRelease && !compatibleHotRelease(state, mask._hotStableRelease)));
      restore.textContent = restore.disabled ? '当前安装包无法恢复' : '恢复正式版内容';
      paintDevCard(zone, 'hot', data);
      if (native) getInstalledApkInfo(state).then(function (inst) {
        if (!current()) return;
        data.inst = inst;
        setDevLine(zone, 'base', inst.version && (inst.version !== active || inst.isDev) ?
          '安装包：' + (inst.isDev ? '开发版 ' : '正式版 ') + shortVersion(inst.version) : '');
        paintDevCard(zone, 'apk', data);
      });
    });
  }

  function renderDevZone(mask, prefix) {
    if (typeof document === 'undefined') return;
    if (!isDevUnlocked()) return;
    if (!mask || typeof mask.querySelector !== 'function') return;
    prefix = prefix || detectDialogPrefix();
    var root = devDialogRoot(mask, prefix);
    if (!root) return;
    var zone = root.querySelector('[data-hot-dev-zone]');
    if (zone || !root.insertBefore) return;
    var checking = root.getAttribute('data-hot-checking') === '1';
    var expanded = !mask._hotDevCollapsed;
    zone = document.createElement('section');
    zone.className = 'hot-dev-zone';
    zone.setAttribute('data-hot-dev-zone', '');
    zone.innerHTML = devZoneHtml(checking, expanded);
    root.insertBefore(zone, root.querySelector('.' + dialogClassNames(prefix).actions));
    zone.addEventListener('click', function (e) {
      var el = e.target.closest('[data-dev]');
      if (!el || el.disabled || el.hidden) return;
      e.stopPropagation();
      var action = el.getAttribute('data-dev');
      if (action === 'hide') {
        setDevUnlocked(false);
        removeDevZones();
        return;
      }
      if (action === 'toggle') {
        expanded = !expanded;
        mask._hotDevCollapsed = !expanded;
        el.setAttribute('aria-expanded', String(expanded));
        zone.querySelector('.hot-dev-body').hidden = !expanded;
        if (expanded && !checking && !zone._hotDevData) refreshDevZone(zone, mask);
        return;
      }
      if (checking || currentOperation || !mask._hotSwitchChannel) return;
      if (action === 'refresh') {
        if (!expanded) {
          var loaded = !!zone._hotDevData;
          zone.querySelector('[data-dev="toggle"]').click();
          if (!loaded) return;
        }
        return refreshDevZone(zone, mask);
      }
      devZoneAction(mask, action, zone._hotDevData);
    });
    // 检查中只挂载入口，复用遮罩显示正式结果后再请求一次开发版元数据。
    if (!checking && expanded) refreshDevZone(zone, mask);
  }

  function waitForMaskGone(mask) {
    return new Promise(function (resolve) {
      var done = false;
      function finish() { if (done) return; done = true; resolve(); }
      if (!mask || mask.isConnected === false || mask.parentNode === null) { finish(); return; }
      var t0 = Date.now();
      (function check() {
        if (done) return;
        if (!mask || mask.isConnected === false || mask.parentNode === null) return finish();
        if (Date.now() - t0 >= 250) return finish();
        setTimeout(check, 15);
      })();
    });
  }

  function devZoneAction(mask, action, data) {
    if (!data) return;
    var pending = data.state && data.state.pendingVersion;
    var gone = waitForMaskGone(mask);
    mask._hotSwitchChannel();
    gone.then(function () {
      if (action === 'hot') return beginDevTask(function () {
        if (compatiblePending(data.state) && isDevVersionLabel(pending)) return restartPendingDev(pending);
        return doDevCheckHotUpdate(data.hot);
      });
      if (action === 'apk') return beginDevTask(function () { return doDevInstallApk(data.apk); });
      if (action === 'restore') return devRestoreStable();
    }).catch(function () {});
  }

  function beginDevTask(fn) {
    if (currentOperation || devFlowDepth > 0) return Promise.resolve({ status: 'busy' });
    if (activeTask) {
      var pending = activeTask;
      return Promise.resolve(pending).catch(function () {}).then(function () {
        return beginDevTask(fn);
      });
    }
    activeTaskIsManual = false;
    var task = (async function () {
      devFlowDepth++;
      try {
        return await fn();
      } catch (e) {
        return { status: 'error', error: e && e.message ? e.message : String(e) };
      } finally {
        devFlowDepth--;
      }
    })();
    activeTask = task;
    return task.finally(function () {
      if (activeTask === task) {
        activeTask = null;
        activeTaskIsManual = false;
      }
    });
  }

  async function devErrorDialog(title, err) {
    var msg = err && err.message ? err.message : String(err);
    try {
      await showActionDialog({ title: title, desc: msg, confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok' });
    } catch (e) {}
    return { status: 'error', error: msg };
  }

  async function restartPendingDev(version) {
    try {
      var ap = getAdapter();
      var state = await ap.getState();
      if (!compatiblePending(state) || state.pendingVersion !== version || !isDevVersionLabel(version)) {
        throw new Error('待生效版本已改变或不兼容，请重新检查更新');
      }
      if (state.platform === 'web' && !await cachedManifest(await readHotMeta(true), 'pending', true)) {
        throw new Error('待生效资源不完整，请重新启动应用后再试');
      }
      await ap.activate(version);
      return { status: 'restarting', version: version };
    } catch (e) { return devErrorDialog('重启失败', e); }
  }

  async function doDevCheckHotUpdate(snapshot) {
    var cfg = devChannelConfig();
    if (!cfg) return devErrorDialog('开发通道未配置', new Error('当前应用没有开发版通道配置'));
    var state = null;
    try { state = await getAdapter().getState(); } catch (e) { state = null; }
    reconcileDevInstalled(state);

    // 1) 获取开发版 release.json（带可取消进度层）
    var fetched = null;
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var overlay = (typeof document !== 'undefined') ? showProgressOverlay('检查开发版', snapshot ? '正在核对更新内容…' : '正在获取开发版信息…') : null;
    var cancelled = false;
    if (overlay) overlay.onCancel(function () { cancelled = true; try { if (ctrl) ctrl.abort(); } catch (e) {} });
    try {
      fetched = snapshot || await fetchDevRelease(ctrl ? ctrl.signal : null, { cfg: cfg });
    } catch (e) {
      if (overlay) { try { overlay.close(); } catch (e2) {} }
      if (cancelled || isCancelError(e)) return { status: 'cancelled' };
      var msg = e && e.message ? e.message : String(e);
      if (/request failed|获取失败|超时|Failed to fetch/i.test(msg)) {
        return devErrorDialog('获取开发版失败', new Error('无法获取开发版信息（' + msg + '）。\n请确认 GitHub 可访问后重试。'));
      }
      return devErrorDialog('获取开发版失败', e);
    }
    if (cancelled) return { status: 'cancelled' };

    var rel = fetched.release;
    var base = fetched.base;
    var eligibility = devHotEligibility(state, rel);
    if (eligibility !== 'install' && overlay) { overlay.close(); overlay = null; }
    if (eligibility === 'unknown') return devErrorDialog('无法检查开发版', '请重新读取本机版本后再试。');
    if (eligibility === 'restart') return restartPendingDev(rel.version);
    if (eligibility === 'mismatch') {
      await showActionDialog({
        title: '开发版热更不适用于当前安装包',
        desc: '开发热更基线：' + rel.baseLine + '，当前安装包基线：' + (state.baseLine || '未知') + '。' +
          (rel.minBase ? '\n最低要求：' + rel.minBase + '。' : '') + '\n请等待匹配的热更或安装兼容的安装包，不要降级。',
        confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
      });
      return { status: 'base-mismatch', release: rel };
    }

    var ap = getAdapter();
    var curVersion = state.activeVersion;
    if (eligibility === 'reinstall' || eligibility === 'blocked') {
      if (eligibility === 'reinstall') {
        var again = await showActionDialog({
          title: '开发版已是最新',
          desc: '正在运行开发版 ' + shortVersion(curVersion) + '，是否重新下载？',
          cancelText: '取消', cancelValue: 'cancel',
          confirmText: '重新下载开发版', confirmValue: 'reinstall'
        });
        if (again !== 'reinstall') return { status: 'up-to-date', version: rel.version };
        var re = await reapplyUpdate(base, rel, state || {}, {
          skipConfirm: true,
          progressTitle: '正在重新下载开发版 v' + rel.version
        });
        if (re && (re.status === 'restarting' || re.status === 'done')) {
          setDevInstalled({
            version: rel.version, buildId: rel.buildId, commit: rel.commit, builtAt: rel.builtAt,
            prevVersion: (state && state.activeVersion) || '', appliedAt: Date.now()
          });
          return { status: 'restarting', version: rel.version, release: rel };
        }
        return re || { status: 'error', error: '重新下载失败' };
      }
      await showActionDialog({
        title: '开发版已是最新',
        desc: '当前开发版 ' + shortVersion(curVersion) + ' 不低于远端开发版 ' + shortVersion(rel.version) + '，开发通道不降级。',
        confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
      });
      return { status: 'up-to-date', version: curVersion };
    }

    // 2) 拉清单计算差异并确认
    var manifest = null;
    try {
      manifest = await fetchManifest(rel, base, ctrl && ctrl.signal);
    } catch (e) {
      if (overlay) overlay.close();
      if (isCancelError(e)) return { status: 'cancelled' };
      return devErrorDialog('获取开发版清单失败', e);
    }
    var localManifest = null;
    try { localManifest = await ap.readLocalManifest(); } catch (e) { localManifest = null; }
    if (overlay) overlay.close();
    if (cancelled) return { status: 'cancelled' };
    if (localManifest && localManifest.version !== (state && state.activeVersion)) localManifest = null;
    var diff = computeDiff(localManifest, manifest, state && state.activeVersion);
    var decision = await showActionDialog({
      title: '发现开发版 ' + shortVersion(rel.version),
      desc: '提交 ' + rel.commit.slice(0, 8) + ' · ' + formatDevTime(rel.builtAt) + '\n当前：' + shortVersion(curVersion) +
        (sameSource(state, rel) ? '\n与当前版本源码相同，仅需测试开发构建时切换。' : '') +
        '\n预计下载：' + formatBytes(diff.totalBytes) + '（' + diff.changed.length + ' 个文件）' +
        '\n重启后生效。恢复正式版内容不会更换安装包。',
      cancelText: '取消', cancelValue: 'cancel',
      confirmText: '立即更新', confirmValue: 'update'
    });
    if (decision !== 'update') return { status: 'cancelled' };

    var result = await performUpdate(base, rel, manifest, diff, state || {}, {
      progressTitle: '正在更新到开发版 v' + rel.version
    });
    if (result.status === 'done') {
      setDevInstalled({
        version: rel.version, buildId: rel.buildId, commit: rel.commit, builtAt: rel.builtAt,
        prevVersion: (state && state.activeVersion) || '', appliedAt: Date.now()
      });
      var restart = await showActionDialog({
        title: '开发版更新完成',
        desc: '开发版 ' + shortVersion(rel.version) + ' 已下载完成，\n重启应用后生效。',
        cancelText: '稍后重启', cancelValue: 'later',
        confirmText: '立即重启', confirmValue: 'restart'
      });
      if (restart === 'restart') {
        try { await ap.activate(rel.version); } catch (e) { return devErrorDialog('重启失败', e); }
        return { status: 'restarting', version: rel.version, release: rel };
      }
      return { status: 'updated', restartDeferred: true, version: rel.version, release: rel };
    }
    if (result.status === 'cancelled') return { status: 'cancelled' };
    return devErrorDialog('开发版更新失败', new Error(result.error || '未知错误'));
  }

  function devCheckHotUpdate() {
    return beginDevTask(function () { return doDevCheckHotUpdate(); });
  }

  async function doDevInstallApk(snapshot) {
    if (!isNativePlatform()) {
      await showActionDialog({
          title: '暂不支持', desc: 'PWA 不支持安装包更新，请使用「开发热更」。',
        confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
      });
      return { status: 'unsupported' };
    }
    var cfg = devChannelConfig();
    if (!cfg || !cfg.apkName || !cfg.apkUrl) return devErrorDialog('开发通道未配置', new Error('缺少安装包地址配置'));
    var fetched = null;
    var cancelled = false;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    try {
      var overlay = (!snapshot && typeof document !== 'undefined') ? showProgressOverlay('检查开发版安装包', '正在获取安装包信息…') : null;
      if (overlay) overlay.onCancel(function () {
        cancelled = true;
        if (ctrl) ctrl.abort();
        overlay.close();
      });
      try {
        fetched = snapshot || await fetchDevApkMeta(ctrl ? ctrl.signal : null);
        if (cancelled) return { status: 'cancelled' };
      } finally {
        if (overlay && !cancelled) overlay.close();
      }
    } catch (e) {
      if (cancelled || isCancelError(e)) return { status: 'cancelled' };
      var em = e && e.message ? e.message : String(e);
      if (/HTTP 404/.test(em)) {
        await showActionDialog({
          title: '尚未构建开发版安装包',
          desc: 'GitHub Actions 尚未产出 dev-apk.json。\n请在仓库 Actions 中手动运行 dev-build，并选择包含 apk 的构建类型（both / apk）。',
          confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
        });
      } else {
        return devErrorDialog('获取开发版安装包失败', e);
      }
      return { status: 'error', error: em };
    }
    var meta = fetched.meta;
    var inst = await getInstalledApkInfo();
    var eligibility = apkEligibility(meta, inst);
    if (eligibility === 'unknown' || eligibility === 'blocked') {
      await showActionDialog({
        title: '无法安装开发版安装包',
        desc: eligibility === 'unknown' ? '无法读取本机安装包版本号，请刷新后重试。' :
          '开发版安装包版本号（' + meta.versionCode + '）不高于本机（' + inst.versionCode + '）。\nAndroid 不允许降级安装，请等待新构建。',
        confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
      });
      return { status: 'cannot-install', meta: meta, current: inst };
    }
    var reinstall = eligibility === 'reinstall';
    var decision = await showActionDialog({
      title: reinstall ? '开发版安装包已是最新' : '发现开发版安装包 ' + shortVersion(meta.version),
      desc: '提交 ' + meta.commit.slice(0, 8) + ' · ' + formatBytes(meta.size) +
        '\n本机安装包：' + (inst.version ? shortVersion(inst.version) : inst.versionCode) +
        '\n将覆盖安装。恢复正式版内容不会还原安装包；Android 不允许降级，可能需要等待更高版本的正式包。卸载会清除本机数据，请先备份。',
      cancelText: '取消', cancelValue: 'cancel',
      confirmText: reinstall ? '重新下载安装' : '下载并安装', confirmValue: 'install'
    });
    if (decision !== 'install') return reinstall ? { status: 'up-to-date', version: meta.version } : { status: 'cancelled' };
    var AU = global.AppUpdate;
    var mirrors = (cfg.mirrors || []).slice();
    if (AU && typeof AU.downloadDevApk === 'function') {
      try {
        var result = await AU.downloadDevApk(meta, { mirrors: mirrors, url: cfg.apkUrl });
        if (result && result.status && result.status !== 'done') return result;
        return { status: result && result.status || 'started', version: meta.version, meta: meta };
      } catch (e) { return devErrorDialog('下载开发版安装包失败', e); }
    }
    if (AU && typeof AU.downloadApkWithUI === 'function') {
      await AU.downloadApkWithUI(cfg.apkUrl, meta.size, { dev: true, mirrors: mirrors, expectedSha256: meta.sha256, filename: meta.file || cfg.apkName });
      return { status: 'started', version: meta.version, meta: meta };
    }
    if (typeof global.open === 'function') {
      try { global.open(cfg.apkUrl); } catch (e) {}
    }
    return devErrorDialog('无法自动下载', new Error('AppUpdate 模块不可用，请手动下载：' + cfg.apkUrl));
  }

  function devInstallApk() {
    return beginDevTask(function () { return doDevInstallApk(); });
  }

  async function doDevRestoreStable() {
    var ap = getAdapter();
    var state = null;
    try { state = await ap.getState(); } catch (e) { state = null; }
    var inst = reconcileDevInstalled(state);
    var activeDev = (state && isDevVersionLabel(state.activeVersion)) ? String(state.activeVersion) : '';
    if (!inst && !activeDev) {
      await showActionDialog({
        title: '恢复正式版',
        desc: '当前不是开发版热更状态（没有可回退的开发版热更记录）。',
        confirmText: '知道了', confirmValue: 'ok', cancelValue: 'ok'
      });
      return { status: 'noop' };
    }
    var devVersion = inst ? inst.version : activeDev;
    var choice = await showActionDialog({
      title: '恢复正式版内容',
      desc: '当前开发版热更：v' + devVersion + '\n将重新' + (isNativePlatform() ? '热更' : '下载') +
        '并切换到正式版本，完成后应用重启。' +
        (isNativePlatform() ? '\n若当前安装的是开发版 APK，此操作只恢复 Web 内容，不会卸载安装包。' : '\n下载期间现有缓存保持可用。'),
      cancelText: '取消', cancelValue: 'cancel',
      confirmText: '恢复正式版', confirmValue: 'restore'
    });
    if (choice !== 'restore') return { status: 'cancelled' };
    try {
      var baseUrls = getBaseUrls();
      if (!baseUrls.length) throw new Error('没有可用的正式站点地址');
      var fetched = await fetchRelease(baseUrls, null);
      var res = await reapplyUpdate(fetched.base, fetched.release, state || {}, {
        skipConfirm: true,
        progressTitle: '正在恢复正式版 v' + fetched.release.version
      });
      if (res && (res.status === 'restarting' || res.status === 'done')) {
        clearDevInstalled();
      }
      return res || { status: 'error', error: '恢复正式版失败' };
    } catch (e) {
      if (isCancelError(e)) return { status: 'cancelled' };
      return devErrorDialog('恢复正式版失败', e);
    }
  }

  function devRestoreStable() {
    return beginDevTask(function () { return doDevRestoreStable(); });
  }

  async function fetchVersionMeta(base, signal) {
    try {
      var url = joinUrl(base, 'version.json') + '?t=' + Date.now();
      var json = await fetchWithTimeout(url, { cache: 'no-cache' }, CHANGELOG_TIMEOUT, signal, function (res) {
        return res && res.ok ? res.text().then(JSON.parse) : null;
      });
      return (json && typeof json === 'object') ? json : null;
    } catch (e) { return null; }
  }

  // 清掉指定版本之外的旧缓存：full=false 只清热更桶（hot-<app>-*）；full=true 清掉全部业务/数据缓存
  async function clearPwaOldCaches(version, full) {
    var keep = {};
    var meta = await readHotMeta();
    if (!meta || meta.activeVersion !== version || !hotBucket(meta, 'active')) return;
    keep[hotBucket(meta, 'active')] = true;
    keep[HOT_META_CACHE] = true;
    try {
      if (global.caches && typeof global.caches.keys === 'function') {
        var keys = await global.caches.keys();
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (keep[k]) continue;
          if (!full && k.indexOf('hot-' + APP + '-') !== 0) continue;
          try { await global.caches.delete(k); } catch (e) {}
        }
      }
    } catch (e) {}
    if (full) {
      try {
        ['bk_pwa_version', 'cx_pwa_version', 'bk_all_cached'].forEach(function (k) {
          try { global.localStorage.removeItem(k); } catch (e) {}
        });
      } catch (e) {}
    }
  }

  async function finishReapply(result, ap, release, setStatus, failDialog, activateOpts) {
    if (result && result.status === 'done') {
      setStatus('更新完成');
      try {
        await ap.activate(release.version, activateOpts);
      } catch (e) {
        return failDialog('重启失败', e && e.message ? e.message : String(e));
      }
      return { status: 'restarting', version: release.version };
    }
    if (result && result.status === 'cancelled') {
      setStatus('已取消');
      return { status: 'cancelled' };
    }
    setStatus('重新下载失败');
    return failDialog('更新失败', (result && result.error) || '未知错误');
  }

  // "重新下载/重新热更"：
  // - 原生（APK）：读取 APK 内置基准包清单，按基准包计算差异，只下载基准包之后变化的文件；
  //   提交时 fromBase=true 让插件从暂存区 + APK 内置资源重建版本目录（等价于还原到基准包后重新热更）；
  // - PWA：下载到独立暂存桶（失败/取消不影响现有缓存），校验通过后切换为新版本桶再清理旧缓存：
  //   默认只清热更桶；确认框里选"彻底重装"时额外清空全部缓存。
  // 两种方式都先显示预计下载大小确认框，用户确认后才开始下载。
  async function reapplyUpdate(base, release, state, opts) {
    opts = opts || {};
    var ap = getAdapter();
    var statusEl = opts.statusEl || null;
    function setStatus(text) { if (statusEl) { try { statusEl.textContent = text; } catch (e) {} } }
    function failDialog(title, desc) {
      return showActionDialog({
        title: title,
        desc: desc,
        confirmText: '知道了',
        confirmValue: 'ok',
        cancelValue: 'ok'
      }).then(function () { return { status: 'error', error: desc }; });
    }
    var native = isNativePlatform();
    // 同基线可降低 Web 版本；“重新热更”和“恢复正式版”不能绕过相同的守卫。
    if (!compatibleHotRelease(state, release)) {
      await failDialog('当前安装包无法应用此版本', '当前安装包基线：' +
        ((state && (state.baseLine || baseLineOf(state.baseVersion))) || '未知') + '，目标基线：' + release.baseLine +
        (release.minBase ? '，最低要求：' + release.minBase : '') + '。请等待兼容版本。');
      return { status: 'base-mismatch', release: release };
    }
    var manifest = null;
    try {
      manifest = await fetchManifest(release, base, opts.signal);
    } catch (e) {
      if (isCancelError(e)) return { status: 'cancelled' };
      return failDialog('重新下载失败', e && e.message ? e.message : String(e));
    }
    if (native) {
      if (!state || !state.fromBaseSupported) {
        return failDialog('重新下载失败', '当前安装包版本过低，不支持从基准包重新热更，请更新 App 安装包');
      }
      var baseVersion = state.baseVersion || BUILD_VERSION;
      var baseManifest = null;
      try { baseManifest = await ap.readBaseManifest(); } catch (e) { baseManifest = null; }
      if (!baseManifest || baseManifest.version !== baseVersion) {
        return failDialog('重新下载失败', '读取基准包清单失败（基准版本 ' + baseVersion + '）');
      }
      var baseDiff = computeDiff(baseManifest, manifest, baseVersion);
      if (!opts.skipConfirm) {
        var confirmNative = await showActionDialog({
          title: opts.confirmTitle || '重新热更',
          desc: '将以基准包 v' + baseVersion + ' 为基础重新下载并重建 v' + release.version + '。\n预计下载：' +
            formatBytes(baseDiff.totalBytes) + '（' + baseDiff.changed.length + ' 个文件）\n完成后应用将自动重启。',
          cancelText: '取消',
          cancelValue: 'cancel',
          confirmText: opts.confirmText || '开始重新热更',
          confirmValue: 'go'
        });
        if (confirmNative !== 'go') return { status: 'cancelled' };
      }
      setStatus('正在重新热更…');
      var nativeResult = await performUpdate(base, release, manifest, baseDiff, { activeVersion: baseVersion }, {
        fromBase: true,
        progressTitle: opts.progressTitle || ('正在从基准包 v' + baseVersion + ' 重新热更到 v' + release.version)
      });
      return finishReapply(nativeResult, ap, release, setStatus, failDialog);
    }
    // PWA：全量重新下载到独立暂存桶
    var fullDiff = computeDiff(null, manifest, state && state.activeVersion);
    var confirmPwa = 'normal';
    if (!opts.skipConfirm) {
      confirmPwa = await showActionDialog({
        title: '重新下载',
        desc: '将重新下载 v' + release.version + ' 的全部文件，完成后自动刷新。\n预计下载：' +
          formatBytes(fullDiff.totalBytes) + '（' + fullDiff.changed.length + ' 个文件）\n下载期间现有缓存保持可用；完成后清理旧的热更缓存。\n选“彻底重装”会额外清空全部缓存（含离线/数据缓存）。',
        cancelText: '取消',
        cancelValue: 'cancel',
        extraText: '彻底重装',
        extraValue: 'full',
        confirmText: '重新下载',
        confirmValue: 'normal'
      });
      if (confirmPwa !== 'normal' && confirmPwa !== 'full') return { status: 'cancelled' };
    }
    var full = confirmPwa === 'full';
    setStatus(full ? '正在彻底重装…' : '正在重新下载…');
    var pwaResult = await performUpdate(base, release, manifest, fullDiff, { activeVersion: state && state.activeVersion }, {
      reinstall: true,
      progressTitle: opts.progressTitle || ('正在重新下载 v' + release.version)
    });
    return finishReapply(pwaResult, ap, release, setStatus, failDialog, { reinstall: true, full: full });
  }

  async function checkForUpdates(opts) {
    opts = opts || {};
    var manual = !!opts.manual;
    var startupPrompt = !!opts.startupPrompt;
    var statusEl = opts.statusEl || null;
    function setStatus(text) {
      if (statusEl) {
        try { statusEl.textContent = text; } catch (e) {}
      }
    }
    if (manual) setStatus('检查中…');

    if (activeTask) {
      if (manual && !activeTaskIsManual) {
        // 自动检查在飞时用户又点了检查更新：先给出“检查中”界面，等自动任务结束后再按手动方式完整检查一次
        var waitIndicator = opts.__indicator || showCheckingDialog('检查更新');
        try { await activeTask; } catch (e) {}
        return checkForUpdates({
          manual: true,
          statusEl: statusEl,
          signal: opts.signal,
          __indicator: waitIndicator
        });
      }
      if (opts.__indicator) {
        try { opts.__indicator.close(); } catch (e) {}
      }
      return activeTask;
    }

    activeTaskIsManual = manual;
    var task = (async function () {
      var indicator = null;
      function closeIndicator() {
        if (!indicator) return;
      var ind = indicator;
      indicator = null;
      try { ind.close(); } catch (e) {}
      try {
        if (typeof ind.waitClosed === 'function') return ind.waitClosed();
      } catch (e) {}
      return Promise.resolve();
    }
      // 结果弹框：优先原地复用“检查中”弹框；若用户已手动关掉检查中弹框，则等关闭落地后再开新弹框
      function askResult(o) {
        o.stableRelease = release;
        var ind = indicator;
        indicator = null;
        if (ind && typeof ind.isOpen === 'function' && ind.isOpen() && typeof ind.reuse === 'function') {
          return ind.reuse(o);
        }
        var wait = Promise.resolve();
        if (ind) {
          try { ind.close(); } catch (e) {}
          try { if (typeof ind.waitClosed === 'function') wait = ind.waitClosed(); } catch (e) {}
        }
        return wait.then(function () { return showActionDialog(o); });
      }
      try {
        if (manual) {
          indicator = opts.__indicator || showCheckingDialog('检查更新');
          opts.__indicator = null;
          setStatus('检查中…');
        }
        if (!manual && !startupPrompt) {
          if (!getAutoCheckSetting()) return { status: 'disabled' };
          try {
            if (typeof global.navigator !== 'undefined' && global.navigator.onLine === false) {
              return { status: 'offline' };
            }
          } catch (e) {}
          var last = parseInt(readLS(LS_LAST) || '0', 10) || 0;
          if (Date.now() - last < CHECK_INTERVAL) return { status: 'throttled' };
        }

        var baseUrls = getBaseUrls();
        if (!baseUrls.length) throw new Error('没有可用的站点地址');
        var fetched = await fetchRelease(baseUrls, manual ? opts.signal : null);
        writeLS(LS_LAST, String(Date.now()));
        var release = fetched.release;
        var base = fetched.base;
        var remoteVersion = release.version;

        // 更新内容懒加载：仅弹窗真正显示时才拉取 changelog.json，失败静默降级
        var changelogPromise = null;
        function loadChangelog() {
          if (!changelogPromise) {
            changelogPromise = fetchChangelog(base, baseUrls, manual ? opts.signal : null).catch(function () { return null; });
          }
          return changelogPromise;
        }

        var ap = getAdapter();
        var state = await ap.getState();
        reconcileDevInstalled(state);
        var kind = classifyVersion(remoteVersion, state, release);
        if (kind === 'hot' && !compatibleHotRelease(state, release)) {
          throw new Error('正式版热更与当前安装包不兼容，请检查安装包版本。');
        }
        var runningDev = isDevVersionLabel(state.activeVersion);
        var noUpdateText = runningDev ? '当前为开发版，正式版 v' + remoteVersion : '已是最新版本';

        if (!manual && startupPrompt) {
          // 新装 APK / 包更后首启检查：忽略自动检查开关与节流；无更新/已忽略时静默，
          // 有更新则直接落入下方统一结果弹框流程（立即更新 / 稍后，用户确认后才下载）
          if (kind === 'none') {
            setStatus(noUpdateText);
            return { status: 'up-to-date', remoteVersion: remoteVersion, currentVersion: state.activeVersion };
          }
          if (readLS(LS_DISMISS) === remoteVersion) {
            return { status: 'dismissed', remoteVersion: remoteVersion };
          }
        } else if (!manual) {
          // 自动检查：无更新静默；有新版本只弹非阻断顶部 toast（恢复旧版自动检查提示），
          // 点“查看详情”再进入手动检查的统一弹窗。
          // 请求期间用户可能已在设置里关闭「自动检查更新」：关闭后不再提示
          if (!getAutoCheckSetting()) return { status: 'disabled' };
          if (kind === 'none') {
            setStatus(noUpdateText);
            return { status: 'up-to-date', remoteVersion: remoteVersion, currentVersion: state.activeVersion };
          }
          if (readLS(LS_DISMISS) === remoteVersion) {
            return { status: 'dismissed', remoteVersion: remoteVersion };
          }
          setStatus(kind === 'base' ? (isNativePlatform() ? '需要更新安装包' : '需要更新应用') : ('发现新版本 v' + remoteVersion));
          showUpdateToast(remoteVersion);
          return { status: kind === 'base' ? 'base' : 'available', notified: 'toast', remoteVersion: remoteVersion };
        }

        // ── 手动检查：所有结果都用统一弹窗展示（即使传了 statusEl 也弹窗，statusEl 仅作补充状态） ──
        if (kind === 'none') {
          setStatus(noUpdateText);
          var extraCancelText = '';
          var extraCancelValue = 'ok';
          if (runningDev) {
            // 解锁时由开发面板负责恢复；隐藏后也要给用户留下可辨识的返回路径。
            if (compatibleHotRelease(state, release) && (!isNativePlatform() || state.fromBaseSupported)) {
              extraCancelText = '恢复正式版内容';
              extraCancelValue = 'restore';
            }
          } else if (isNativePlatform()) {
            // 只有已应用过热更、且插件支持从基准包重建时才提供"重新热更"（回退基准包+重新热更）
            if (state.fromBaseSupported && state.activeVersion && state.activeVersion !== state.baseVersion && compatibleHotRelease(state, release)) {
              extraCancelText = '重新热更';
              extraCancelValue = 'reapply';
            }
          } else {
            try {
              if (global.caches && typeof global.caches.keys === 'function') {
                extraCancelText = '重新下载';
                extraCancelValue = 'reapply';
              }
            } catch (e) {}
          }
          var noneChoice = await askResult({
            title: '检查更新',
            desc: runningDev ? '当前运行开发版 ' + shortVersion(state.activeVersion) + '\n最新正式版：v' + remoteVersion +
              (compatibleHotRelease(state, release) ? '' : '（与安装包不兼容）') :
              '当前已是最新版本（v' + (state.activeVersion || BUILD_VERSION) + '）。',
            cancelText: extraCancelText || undefined,
            cancelClickValue: extraCancelValue,
            cancelValue: 'ok',
            confirmText: '知道了',
            confirmValue: 'ok',
            changelog: {
              load: loadChangelog,
              current: runningDev ? release.version : (state.activeVersion || BUILD_VERSION),
              latest: release.version,
              inline: 'current'
            }
          });
          if (noneChoice === 'restore') {
            devFlowDepth++;
            try { return await doDevRestoreStable(); } finally { devFlowDepth--; }
          }
          if (noneChoice === 'reapply') {
            var reapplyResult = await reapplyUpdate(base, release, state, { signal: opts.signal, statusEl: statusEl });
            if (reapplyResult && reapplyResult.status !== 'restarting') {
              return reapplyResult;
            }
            return { status: 'restarting', version: release.version, reinstall: true };
          }
          return { status: 'up-to-date', remoteVersion: remoteVersion, currentVersion: state.activeVersion };
        }

        if (kind === 'base') {
          var nativeBase = isNativePlatform();
          var requiredBase = (release && release.minBase) || release.baseLine;
          setStatus(nativeBase ? '需要更新安装包' : '需要更新应用');
          var vmeta = await fetchVersionMeta(base, opts.signal);
          var sizeLine = '';
          if (vmeta && typeof vmeta.apk_size === 'number' && vmeta.apk_size > 0) {
            sizeLine = '\n安装包大小：' + formatBytes(vmeta.apk_size);
          }
          // 「当前版本」必须取用户实际在跑的版本（热更版本），不能只取安装包版本：
          // 0.8.6 = 安装包 0.8.0 + 第 6 次热更，若只显示 0.8.0，包更到 0.9.0 时会让人以为版本先退回去了
          var runVersion = state.activeVersion || state.baseVersion || BUILD_VERSION;
          var runBaseLine = state.baseLine || baseLineOf(runVersion) || BASE_LINE;
          var baseChoice = await askResult({
            title: nativeBase ? '需要更新安装包' : '需要更新应用',
            desc: nativeBase
              ? ('发现新版本 v' + remoteVersion + '，需要先更新 App 安装包。\n当前版本：v' + runVersion + '（安装包 ' + runBaseLine +
                '），新版本要求：' + requiredBase + '。' + sizeLine)
              : ('发现新版本 v' + remoteVersion + '，当前基础版本过旧，需要先更新应用。\n当前版本：v' + runVersion + '（基础版本 ' + runBaseLine +
                '），新版本要求：' + requiredBase + '。' + sizeLine),
            cancelText: '稍后',
            confirmText: '去更新',
            confirmValue: 'update',
            cancelValue: 'later',
            changelog: {
              load: loadChangelog,
              current: runVersion,
              latest: release.version,
              inline: 'between'
            }
          });
          if (baseChoice === 'developer') return { status: 'base', action: 'developer', remoteVersion: remoteVersion };
          if (baseChoice !== 'update') {
            writeLS(LS_DISMISS, remoteVersion);
            return { status: 'base', action: 'later', remoteVersion: remoteVersion };
          }
          var opened = openBaseUpdate(release);
          if (!opened) {
            await askResult({
              title: nativeBase ? '更新安装包' : '更新应用',
              desc: nativeBase
                ? '请前往应用商店或发布页面下载安装新版本 v' + remoteVersion + '。'
                : '请刷新页面或重新打开应用以完成基础版本更新（v' + remoteVersion + '）。',
              confirmText: '知道了',
              confirmValue: 'ok',
              cancelValue: 'ok'
            });
          }
          return { status: 'base', action: 'update', remoteVersion: remoteVersion };
        }

        // kind === 'hot'
        setStatus('发现新版本 v' + remoteVersion);
        var manifest = await fetchManifest(release, base, opts.signal);
        var localManifest = null;
        try { localManifest = await ap.readLocalManifest(); } catch (e) { localManifest = null; }
        if (localManifest && localManifest.version !== state.activeVersion) localManifest = null;
        var diff = computeDiff(localManifest, manifest, state.activeVersion);

        setStatus('发现新版本 v' + remoteVersion);
        var decision = await askResult({
          title: '发现新版本 v' + remoteVersion,
          desc: '当前版本：v' + (state.activeVersion || BUILD_VERSION) + '\n预计下载：' +
            formatBytes(diff.totalBytes) + '（' + diff.changed.length + ' 个文件）',
          cancelText: '稍后',
          confirmText: '立即更新',
          confirmValue: 'update',
          cancelValue: 'later',
          changelog: {
            load: loadChangelog,
            current: state.activeVersion || BUILD_VERSION,
            latest: release.version,
            inline: 'between'
          }
        });
        if (decision === 'developer') return { status: 'available', action: 'developer', remoteVersion: remoteVersion };
        if (decision !== 'update') {
          writeLS(LS_DISMISS, remoteVersion);
          return { status: 'available', dismissed: true, remoteVersion: remoteVersion };
        }

        setStatus('正在更新…');
        var result = await performUpdate(base, release, manifest, diff, state, opts);
        if (result.status === 'done') {
          setStatus('更新完成');
          var restartChoice = await askResult({
            title: '更新完成',
            desc: '新版本 v' + remoteVersion + ' 已下载完成，\n重启应用后生效。',
            cancelText: '稍后重启',
            confirmText: '立即重启',
            confirmValue: 'restart',
            cancelValue: 'later'
          });
          if (restartChoice === 'restart') {
            try {
              await ap.activate(release.version);
            } catch (e) {
              await askResult({
                title: '重启失败',
                desc: String(e && e.message ? e.message : e),
                confirmText: '知道了',
                confirmValue: 'ok',
                cancelValue: 'ok'
              });
              return { status: 'error', error: String(e && e.message ? e.message : e) };
            }
            return { status: 'restarting', version: release.version };
          }
          return { status: 'updated', restartDeferred: true, version: release.version };
        }
        if (result.status === 'cancelled') {
          setStatus('已取消');
          return { status: 'cancelled' };
        }
        setStatus('更新失败');
        await askResult({
          title: '更新失败',
          desc: result.error || '未知错误',
          confirmText: '知道了',
          confirmValue: 'ok',
          cancelValue: 'ok'
        });
        return { status: 'error', error: result.error };
      } catch (e) {
        if (isCancelError(e)) return { status: 'cancelled' };
        var msg = e && e.message ? e.message : String(e);
        setStatus('检查更新失败');
        if (manual) {
          try {
            await askResult({
              title: '检查更新失败',
              desc: msg,
              confirmText: '知道了',
              confirmValue: 'ok',
              cancelValue: 'ok'
            });
          } catch (e2) {}
        }
        return { status: 'error', error: msg };
      } finally {
        closeIndicator();
      }
    })();
    // 必须在赋值之后再等待并清理：若任务在第一个 await 之前就同步返回（如节流/关闭自动检查/离线），
    // 放在任务内部 finally 里清理会先于外层赋值执行，activeTask 会被重新赋成这个已结束的 Promise，
    // 之后手动检查 await 它发现结果不在白名单、再次调用 checkForUpdates → 无限微任务递归，页面卡死。
    activeTask = task;
    try {
      return await task;
    } finally {
      if (activeTask === task) {
        activeTask = null;
        activeTaskIsManual = false;
      }
    }
  }

  function cancel() {
    if (!currentOperation || currentOperation.committing) return false;
    currentOperation.cancelled = true;
    currentOperation.progress.setCancellable(false);
    currentOperation.progress.update('正在取消…');
    try { if (currentOperation.controller) currentOperation.controller.abort(); } catch (e) {}
    return true;
  }

  function clearBootWatch() {
    if (!bootWatch) return;
    try { bootWatch.remove(); } catch (e) {}
    bootWatch = null;
  }

  function armBootWatch(ap) {
    if (bootWatch || typeof ap.markBootFailed !== 'function') return;
    var finished = false;
    function fail() {
      if (finished || bootFailed) return;
      finished = true;
      bootFailed = true;
      clearBootWatch();
      Promise.resolve().then(function () {
        try { return ap.markBootFailed(); } catch (e) { return null; }
      }).catch(function () {});
    }
    var onError = function (ev) {
      if (!ev || finished) return;
      var target = ev.target;
      if (target && target !== global) {
        var tag = target.tagName ? String(target.tagName).toUpperCase() : '';
        if (tag === 'SCRIPT') fail();
        return;
      }
      if (ev.type === 'error') fail();
    };
    var onRejection = function () { if (!finished) fail(); };
    var timer = setTimeout(fail, BOOT_TIMEOUT_MS);
    var canListen = typeof global.addEventListener === 'function';
    if (canListen) {
      try {
        global.addEventListener('error', onError, true);
        global.addEventListener('unhandledrejection', onRejection);
      } catch (e) {}
    }
    bootWatch = {
      remove: function () {
        if (!timer) return;
        clearTimeout(timer);
        timer = null;
        if (canListen) {
          try { global.removeEventListener('error', onError, true); } catch (e) {}
          try { global.removeEventListener('unhandledrejection', onRejection); } catch (e) {}
        }
      }
    };
  }

  // 启动清理：此时若更新任务正在进行（自动检查/下载/等待确认），不能立即清理，避免删掉正在下载或
  // 提交的版本；但也不能直接放弃（旧版本缓存会一直残留到下次启动），改为稍后重试，重试有上限。
  function scheduleStartupCleanup() {
    var attempts = 0;
    function run() {
      try {
        if (activeTask || currentOperation) {
          if (attempts < CLEANUP_MAX_RETRY) {
            attempts++;
            setTimeout(run, CLEANUP_RETRY);
          }
          return;
        }
        var ap = getAdapter();
        if (ap.cleanup) Promise.resolve(withCacheLock(function () { return ap.cleanup(); })).catch(function () {});
      } catch (e) {
        if (attempts < CLEANUP_MAX_RETRY) {
          attempts++;
          setTimeout(run, CLEANUP_RETRY);
        }
      }
    }
    setTimeout(run, CLEANUP_DELAY);
  }

  function isStandalonePwa() {
    if (isNativePlatform() || !global.navigator || !CFG.app || !CFG.version) return false;
    var root = typeof document !== 'undefined' && document.documentElement;
    if (root && root.classList && (root.classList.contains('cx-disguise') || root.classList.contains('bk-disguise'))) return false;
    var host = APP === 'books' ? global.BK : global.CX;
    if (host && typeof host.isStandalonePWA === 'function') return host.isStandalonePWA();
    return global.navigator.standalone === true || !!(global.matchMedia && global.matchMedia('(display-mode: standalone)').matches);
  }

  // 页面负责注册 SW。注册失败时 ready 会一直 pending，不能永久挡住主界面。
  function waitForPwaWorker(signal) {
    var sw = global.navigator.serviceWorker;
    if (!sw || !hasCacheStorage()) throw new Error('浏览器不支持离线存储，请检查站点权限。');
    if (sw.controller) return;
    if (!sw.ready) throw new Error('离线服务不可用，请检查浏览器设置。');
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { finish(new Error('离线服务启动超时，请联网后重试。')); }, FETCH_TIMEOUT_MS);
      function abort() { finish(makeCancelError()); }
      function finish(error) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      }
      if (signal && signal.aborted) return abort();
      if (signal) signal.addEventListener('abort', abort);
      sw.ready.then(function () { finish(); }, finish);
    });
  }

  async function installOfflineResources() {
    var meta = await readHotMeta(true);
    if (await cachedManifest(meta, 'active', true)) return { status: 'installed' };
    if (meta && meta.pendingVersion && await cachedManifest(meta, 'pending', true)) return { status: 'pending' };
    var op = startDownload('正在安装离线资源', '正在准备离线服务…');
    var signal = op.controller && op.controller.signal;
    try {
      await waitForPwaWorker(signal);
      if (op.cancelled) throw makeCancelError();
      if (global.navigator.onLine === false) throw new Error('当前处于离线状态，请联网后重试。');
      op.progress.update('正在获取资源清单…', 0);
      var fetched = await fetchRelease(getBaseUrls(), signal);
      var release = fetched.release;
      var base = fetched.base;
      if (compareSemver(release.version, BUILD_VERSION) < 0 ||
          (meta && meta.activeVersion && compareSemver(release.version, meta.activeVersion) < 0)) {
        throw new Error('服务器版本低于本机版本，请稍后重试。');
      }
      var manifest = await fetchManifest(release, base, signal);
      if (op.cancelled) throw makeCancelError();
      // 从旧页面首次进入时，准备离线资源可能同时涉及升级。仍需得到用户确认。
      if (release.version !== BUILD_VERSION) {
        endDownload(op);
        var choice = await showActionDialog({
          title: '安装离线资源并更新到 v' + release.version,
          desc: '当前版本：v' + BUILD_VERSION + '\n需要下载 ' + formatBytes(manifest.totalSize) + '，完成后自动刷新。',
          confirmText: '安装并更新', confirmValue: 'install', cancelText: '稍后', hideDevZone: true
        });
        if (choice !== 'install') return { status: 'cancelled' };
        op = startDownload('正在安装离线资源', '准备下载…');
      }
      var diff = computeDiff(null, manifest);
      var result = await writeUpdate(base, release, manifest, diff, {}, { installOperation: op });
      if (result.status === 'error') throw new Error(result.error);
      if (result.status !== 'done') return result;
      // 首装通常就是当前页面的版本，直接启用离线桶，不刷新、不打断当前阅读。
      await getAdapter().activate(release.version, { noReload: release.version === BUILD_VERSION });
      writeLS(LS_LAST, String(Date.now()));
      op.progress.update('离线资源已就绪', 100);
      await new Promise(function (resolve) { setTimeout(resolve, 450); });
      return { status: 'done', version: release.version };
    } finally {
      endDownload(op);
    }
  }

  async function preparePwa() {
    if (activeTask) return activeTask;
    var task = (async function () {
      while (true) {
        try {
          // 在锁内再次检查本地清单，另一窗口可能已经装好了。
          return await withCacheLock(installOfflineResources);
        } catch (e) {
          if (isCancelError(e)) return { status: 'cancelled' };
          var choice = await showActionDialog({
            title: '离线资源安装未完成', desc: (e && e.message || String(e)) + '\n可稍后从「检查更新」重新下载。',
            confirmText: '重试', confirmValue: 'retry', cancelText: '稍后', hideDevZone: true
          });
          if (choice !== 'retry') return { status: 'error' };
        }
      }
    })();
    activeTask = task;
    activeTaskIsManual = true;
    try {
      var result = await task;
      if (result.status === 'installed' && getAutoCheckSetting()) scheduleAutoCheck(AUTO_DELAY);
      return result;
    } finally {
      if (activeTask === task) {
        activeTask = null;
        activeTaskIsManual = false;
      }
    }
  }

  function onReady() {
    var started = false;
    async function markReady() {
      if (started) return;
      started = true;
      try {
        if (bootFailed) return;
        var ap = getAdapter();
        clearBootWatch();
        if (ap.markBootOk) await ap.markBootOk();
      } catch (e) {}
      scheduleStartupCleanup();
      // 首次离线安装与自动检查更新是两件事。普通浏览器、原生壳和伪装页不下载离线包。
      if (isStandalonePwa()) preparePwa().catch(function () {});
    }
    if (typeof document !== 'undefined' && document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', markReady, { once: true });
    } else {
      setTimeout(markReady, BOOT_SETTLE_MS);
    }
    if (startupBasePrompt) {
      startupBasePrompt = false;
      scheduleAutoCheck(AUTO_DELAY, { startupPrompt: true });
    } else if (!isStandalonePwa() && getAutoCheckSetting()) {
      scheduleAutoCheck(AUTO_DELAY);
    }
  }

  async function init() {
    try {
      var ap = getAdapter();
      var state = null;
      try { state = await ap.getState(); } catch (e) { state = null; }
      if (compatiblePending(state)) {
        // 上次已下载并提交，等待下次启动生效
        try {
          var meta = state.platform === 'web' ? await readHotMeta(true) : null;
          if (state.platform !== 'web' || await cachedManifest(meta, 'pending', true)) {
            await ap.activate(state.pendingVersion);
            return;
          }
          if (meta && meta.pendingVersion === state.pendingVersion) {
            meta.pendingVersion = '';
            meta.pendingCache = '';
            await writeHotMeta(meta);
          }
        } catch (e) {}
      }
      if (state && state.bootPending && state.platform === 'web' && typeof ap.markBootFailed === 'function') {
        if (!state.activeVersion || state.activeVersion !== BUILD_VERSION) {
          // 新版本页面未加载（仍是旧版本脚本）→ 记账并重试/回退
          try { await ap.markBootFailed(); } catch (e) {}
          return;
        }
        // 已加载新版本脚本，等待应用启动确认；出错/超时则重试或回退
        armBootWatch(ap);
      }
      // 新装 APK / 包更后首次启动：baseLine 变化（或首次无记录）则标记一次首启检查
      if (state && isNativePlatform()) {
        var curBaseLine = state.baseLine || baseLineOf(state.baseVersion || BUILD_VERSION) || '0';
        if (curBaseLine && curBaseLine !== '0' && readLS(LS_BASE_SEEN) !== curBaseLine) {
          writeLS(LS_BASE_SEEN, curBaseLine);
          startupBasePrompt = true;
        }
      }
    } catch (e) {}
    if (typeof document !== 'undefined' && document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onReady, { once: true });
    } else {
      onReady();
    }
  }

  // ---------------------------------------------------------------------------
  // 导出
  // ---------------------------------------------------------------------------

  global.CXHotUpdate = {
    version: VERSION,
    app: APP,
    checkForUpdates: checkForUpdates,
    getState: function () { return getAdapter().getState(); },
    getAutoCheckSetting: getAutoCheckSetting,
    setAutoCheckSetting: function (enabled) {
      var on = setAutoCheckSetting(enabled);
      if (!on) hideUpdateToast();
      applyAutoCheckSetting();
      return on;
    },
    applyAutoCheckSetting: applyAutoCheckSetting,
    cancel: cancel,
    dev: {
      isUnlocked: isDevUnlocked,
      setUnlocked: function (on) { return setDevUnlocked(!!on); },
      getInstalled: getDevInstalled,
      clearInstalled: clearDevInstalled,
      config: devChannelConfig,
      fetchRelease: fetchDevRelease,
      fetchApkMeta: fetchDevApkMeta,
      checkHotUpdate: devCheckHotUpdate,
      installApk: devInstallApk,
      restoreStable: devRestoreStable
    },
    // 兼容旧调用；新代码请使用 checkForUpdates
    refreshContent: function () { return checkForUpdates({ manual: true }); },
    checkShell: function () { return checkForUpdates({ manual: true }); },
    _internal: {
      VERSION: VERSION,
      APP: APP,
      BUILD_VERSION: BUILD_VERSION,
      BASE_LINE: BASE_LINE,
      RELEASE_PATH: RELEASE_PATH,
      AUTO_CHECK_DEFAULT: AUTO_CHECK_DEFAULT,
      CHECK_INTERVAL: CHECK_INTERVAL,
      parseSemver: parseSemver,
      compareSemver: compareSemver,
      baseLineOf: baseLineOf,
      classifyVersion: classifyVersion,
      validateRelease: validateRelease,
      validateManifest: validateManifest,
      computeDiff: computeDiff,
      isSafeRelPath: isSafeRelPath,
      joinUrl: joinUrl,
      formatBytes: formatBytes,
      sha256Pure: sha256Pure,
      sha256Hex: sha256Hex,
      utf8Bytes: utf8Bytes,
      bytesToBase64: bytesToBase64,
      getAutoCheckSetting: getAutoCheckSetting,
      setAutoCheckSetting: setAutoCheckSetting,
      getBaseUrls: getBaseUrls,
      fetchWithTimeout: fetchWithTimeout,
      hotCacheName: hotCacheName,
      assetCacheKey: assetCacheKey,
      readHotMeta: readHotMeta,
      writeHotMeta: writeHotMeta,
      createWebAdapter: createWebAdapter,
      getAdapter: getAdapter,
      isNativePlatform: isNativePlatform,
      showActionDialog: showActionDialog,
      showCheckingDialog: showCheckingDialog,
      showProgressOverlay: showProgressOverlay,
      openDialogHtml: openDialogHtml,
      performUpdate: performUpdate,
      clearPwaOldCaches: clearPwaOldCaches,
      reapplyUpdate: reapplyUpdate,
      fetchChangelog: fetchChangelog,
      parseChangelog: parseChangelog,
      selectChangelogView: selectChangelogView,
      renderChangelogVersions: renderChangelogVersions,
      getDialogHost: getDialogHost,
      decodeBase64Text: decodeBase64Text,
      decodeDevCfgString: decodeDevCfgString,
      rc4Bytes: rc4Bytes,
      DEV_CFG_KEY: DEV_CFG_KEY,
      readInjectedDevConfig: readInjectedDevConfig,
      devChannelConfig: devChannelConfig,
      validateDevRelease: validateDevRelease,
      validateDevApkMeta: validateDevApkMeta,
      fetchDevRelease: fetchDevRelease,
      fetchDevApkMeta: fetchDevApkMeta,
      isDevUnlocked: isDevUnlocked,
      setDevUnlocked: setDevUnlocked,
      getDevInstalled: getDevInstalled,
      setDevInstalled: setDevInstalled,
      clearDevInstalled: clearDevInstalled,
      reconcileDevInstalled: reconcileDevInstalled,
      isDevVersionLabel: isDevVersionLabel,
      bindDevTitleTap: bindDevTitleTap,
      renderDevZone: renderDevZone,
      setupDialogDevHooks: setupDialogDevHooks,
      devCheckHotUpdate: devCheckHotUpdate,
      devInstallApk: devInstallApk,
      devRestoreStable: devRestoreStable,
      getInstalledApkInfo: getInstalledApkInfo,
      checkForUpdates: checkForUpdates,
      cancel: cancel,
      init: init,
      preparePwa: preparePwa,
      scheduleStartupCleanup: scheduleStartupCleanup
    }
  };

  if (typeof document !== 'undefined' && CFG.autoInit !== false) {
    try { init(); } catch (e) {}
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
