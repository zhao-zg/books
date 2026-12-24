/*
 * 启动壳最小核心（不可热更、随整包发布）
 * 只提供引导安装/校验/指针切换/回退/种子安装能力，不承载业务 UI。
 * 挂载 window.CXBootstrap（能力与状态）与 window.ShellUpdater（协议核心）。
 */
(function () {
  'use strict';

  var META = null;
  var LS_CURRENT = 'cu_shell_current';
  var LS_PREVIOUS = 'cu_shell_previous';
  var LS_PENDING = 'cu_shell_pending';
  var LS_META = 'cu-shell-meta';
  var META_BUCKET = 'cu-shell-meta';
  var SHELL_META_KEY = 'https://shell.local/__active__';
  var CU_META_BUCKET_PREFIX = 'cu-meta-';
  var CU_DATA_BUCKET_PREFIX = 'cu-data-';

  // ── 工具 ────────────────────────────────────────────────────────────────
  function joinUrl(base, rel) {
    base = String(base || '').replace(/\/+$/, '');
    rel = String(rel || '').replace(/^\/+/, '');
    if (!base || base === '.') return './' + rel;
    return base + '/' + rel;
  }
  function trimSlash(b) { return String(b || '').replace(/\/+$/, '') || '.'; }
  function readLS(key, fallback) {
    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
    catch (e) { return fallback; }
  }
  function writeLS(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function removeLS(key) { try { localStorage.removeItem(key); } catch (e) {} }
  function noop() {}
  function dispatch(name, detail) {
    try {
      if (typeof document !== 'undefined' && document.dispatchEvent) {
        document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
    } catch (e) {}
  }

  // ── SHA-256（WebCrypto 优先，纯 JS 兜底）─────────────────────────────────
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
  function sha256Fallback(bytes) {
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var len = bytes.length;
    var padded = (len + 9 + 63) & ~63;
    var data = new Uint8Array(padded);
    data.set(bytes);
    data[len] = 0x80;
    var bits = len * 8;
    var hi = Math.floor(bits / 0x100000000), lo = bits >>> 0;
    data[padded - 8] = (hi >>> 24) & 255; data[padded - 7] = (hi >>> 16) & 255;
    data[padded - 6] = (hi >>> 8) & 255; data[padded - 5] = hi & 255;
    data[padded - 4] = (lo >>> 24) & 255; data[padded - 3] = (lo >>> 16) & 255;
    data[padded - 2] = (lo >>> 8) & 255; data[padded - 1] = lo & 255;
    var W = new Array(64);
    for (var off = 0; off < padded; off += 64) {
      var i;
      for (i = 0; i < 16; i++) {
        W[i] = (data[off + i * 4] << 24) | (data[off + i * 4 + 1] << 16) | (data[off + i * 4 + 2] << 8) | data[off + i * 4 + 3];
      }
      for (i = 16; i < 64; i++) {
        var s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
        var s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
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
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    var hex = '';
    for (var j = 0; j < 8; j++) hex += ('00000000' + (H[j] >>> 0).toString(16)).slice(-8);
    return hex;
  }
  function sha256Hex(value) {
    var bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    var subtle = typeof crypto !== 'undefined' && crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      return subtle.digest('SHA-256', bytes).then(function (buf) {
        var view = new Uint8Array(buf), hex = '';
        for (var i = 0; i < view.length; i++) hex += ('0' + view[i].toString(16)).slice(-2);
        return hex;
      }).catch(function () { return sha256Fallback(bytes); });
    }
    return Promise.resolve(sha256Fallback(bytes));
  }

  // ── 路径与字节工具 ──────────────────────────────────────────────────────
  function normalizeRelPath(path) {
    var p = String(path || '').replace(/\\/g, '/');
    if (/^[a-zA-Z]:/.test(p) || p.charAt(0) === '/') throw new Error('非法路径（绝对路径）: ' + path);
    var parts = p.split('/'), out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') throw new Error('非法路径（路径越界）: ' + path);
      out.push(seg);
    }
    if (!out.length) throw new Error('非法空路径');
    return out.join('/');
  }
  function isDirEntry(p) { return /\/$/.test(String(p || '')); }
  function bytesToBinary(bytes) {
    var chunk = 0x8000, out = '';
    for (var i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return out;
  }
  function bytesToBase64(bytes) {
    return btoa(bytesToBinary(bytes));
  }
  function decodeText(bytes) {
    return new TextDecoder('utf-8').decode(bytes);
  }
  function mimeFor(path) {
    var s = String(path || '').toLowerCase();
    if (/\.html?$/.test(s)) return 'text/html; charset=utf-8';
    if (/\.js$/.test(s)) return 'application/javascript; charset=utf-8';
    if (/\.mjs$/.test(s)) return 'application/javascript; charset=utf-8';
    if (/\.css$/.test(s)) return 'text/css; charset=utf-8';
    if (/\.json$/.test(s)) return 'application/json; charset=utf-8';
    if (/\.(png|jpg|jpeg|gif|webp|svg|ico)$/.test(s)) return 'image/' + (s.slice(s.lastIndexOf('.') + 1).replace('jpg', 'jpeg').replace('svg', 'svg+xml'));
    if (/\.woff2?$/.test(s)) return 'font/' + s.slice(s.lastIndexOf('.') + 1);
    if (/\.ttf$/.test(s)) return 'font/ttf';
    if (/\.mp3$/.test(s)) return 'audio/mpeg';
    if (/\.pdf$/.test(s)) return 'application/pdf';
    if (/\.txt$/.test(s)) return 'text/plain; charset=utf-8';
    return 'application/octet-stream';
  }

  // ── ZIP 解析（central directory + DecompressionStream('deflate-raw')）─────
  // 旧版 Android WebView 没有 DecompressionStream('deflate-raw')（Chrome <103），
  // 这里内嵌一个纯 JS raw-DEFLATE 解码器兜底，保证离线种子仍可解压。
  var inflateRaw = (function () {
    var MAXBITS = 15;
    var LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    var LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    var DISTS = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    var DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    var ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

    function Huff() {
      this.count = new Array(MAXBITS + 1);
      this.symbol = new Array(320);
    }
    function bits(s, n) {
      var val = 0;
      for (var i = 0; i < n; i++) {
        if (!s.bitcnt) {
          if (s.pos >= s.data.length) throw new Error('压缩数据不完整');
          s.bitbuf = s.data[s.pos++];
          s.bitcnt = 8;
        }
        val |= (s.bitbuf & 1) << i;
        s.bitbuf >>= 1;
        s.bitcnt--;
      }
      return val;
    }
    function construct(h, lens, off, len) {
      var i;
      for (i = 0; i <= MAXBITS; i++) h.count[i] = 0;
      for (i = 0; i < len; i++) h.count[lens[off + i]]++;
      var left = 1;
      for (i = 1; i <= MAXBITS; i++) {
        left <<= 1;
        left -= h.count[i];
        if (left < 0) throw new Error('Huffman 表无效');
      }
      var offs = new Array(MAXBITS + 1);
      offs[1] = 0;
      for (i = 1; i < MAXBITS; i++) offs[i + 1] = offs[i] + h.count[i];
      for (i = 0; i < len; i++) {
        var l = lens[off + i];
        if (l) h.symbol[offs[l]++] = i;
      }
    }
    function decode(h, s) {
      var code = 0, first = 0, index = 0;
      for (var len = 1; len <= MAXBITS; len++) {
        code |= bits(s, 1);
        var count = h.count[len];
        if (code - count < first) return h.symbol[index + (code - first)];
        index += count;
        first += count;
        first <<= 1;
        code <<= 1;
      }
      throw new Error('Huffman 译码失败');
    }

    var fixedLit = null, fixedDist = null;
    function fixedTrees() {
      if (!fixedLit) {
        var l = new Array(288);
        for (var i = 0; i < 144; i++) l[i] = 8;
        for (; i < 256; i++) l[i] = 9;
        for (; i < 280; i++) l[i] = 7;
        for (; i < 288; i++) l[i] = 8;
        var d = new Array(30);
        for (i = 0; i < 30; i++) d[i] = 5;
        fixedLit = new Huff();
        fixedDist = new Huff();
        construct(fixedLit, l, 0, 288);
        construct(fixedDist, d, 0, 30);
      }
    }

    return function inflateRaw(data) {
      var s = { data: data, pos: 0, bitbuf: 0, bitcnt: 0 };
      var out = new Uint8Array(1 << 16);
      var outpos = 0;
      function ensure(extra) {
        if (outpos + extra <= out.length) return;
        var next = out;
        while (next.length < outpos + extra) {
          var tmp = new Uint8Array(next.length * 2);
          tmp.set(next);
          next = tmp;
        }
        out = next;
      }
      var last = 0;
      while (!last) {
        last = bits(s, 1);
        var type = bits(s, 2);
        var lcode = null, dcode = null;
        if (type === 0) {
          // stored：丢弃当前字节剩余位，直接复制
          s.bitbuf = 0;
          s.bitcnt = 0;
          var len = s.data[s.pos] | (s.data[s.pos + 1] << 8);
          var nlen = s.data[s.pos + 2] | (s.data[s.pos + 3] << 8);
          if ((len ^ 0xffff) !== nlen) throw new Error('stored 块长度无效');
          s.pos += 4;
          if (s.pos + len > s.data.length) throw new Error('压缩数据不完整');
          ensure(len);
          out.set(s.data.subarray(s.pos, s.pos + len), outpos);
          outpos += len;
          s.pos += len;
          continue;
        } else if (type === 1) {
          fixedTrees();
          lcode = fixedLit;
          dcode = fixedDist;
        } else if (type === 2) {
          var nlenCodes = bits(s, 5) + 257;
          var ndistCodes = bits(s, 5) + 1;
          var ncode = bits(s, 4) + 4;
          var lens = new Array(320);
          var i;
          for (i = 0; i < 19; i++) lens[i] = 0;
          for (i = 0; i < ncode; i++) lens[ORDER[i]] = bits(s, 3);
          var lencode = new Huff();
          construct(lencode, lens, 0, 19);
          var idx = 0;
          while (idx < nlenCodes + ndistCodes) {
            var sym = decode(lencode, s);
            if (sym < 16) {
              lens[idx++] = sym;
            } else {
              var rep;
              var val = 0;
              if (sym === 16) {
                if (idx === 0) throw new Error('重复码缺少前值');
                val = lens[idx - 1];
                rep = 3 + bits(s, 2);
              } else if (sym === 17) {
                rep = 3 + bits(s, 3);
              } else {
                rep = 11 + bits(s, 7);
              }
              if (idx + rep > nlenCodes + ndistCodes) throw new Error('码长重复越界');
              while (rep--) lens[idx++] = val;
            }
          }
          lcode = new Huff();
          dcode = new Huff();
          construct(lcode, lens, 0, nlenCodes);
          construct(dcode, lens, nlenCodes, ndistCodes);
        } else {
          throw new Error('无效的 DEFLATE 块类型');
        }
        while (true) {
          var sym = decode(lcode, s);
          if (sym < 256) {
            ensure(1);
            out[outpos++] = sym;
          } else if (sym === 256) {
            break;
          } else {
            sym -= 257;
            if (sym >= 29) throw new Error('无效的长度码');
            var copyLen = LENS[sym] + bits(s, LEXT[sym]);
            var dsym = decode(dcode, s);
            if (dsym >= 30) throw new Error('无效的距离码');
            var dist = DISTS[dsym] + bits(s, DEXT[dsym]);
            if (dist > outpos) throw new Error('距离超出已解压数据');
            ensure(copyLen);
            for (var k = 0; k < copyLen; k++) {
              out[outpos] = out[outpos - dist];
              outpos++;
            }
          }
        }
      }
      return out.subarray(0, outpos);
    };
  })();

  function parseZip(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var eocd = -1;
    var min = Math.max(0, bytes.length - 22 - 65535);
    for (var i = bytes.length - 22; i >= min; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP 格式无效（找不到结束记录）');
    var count = dv.getUint16(eocd + 10, true);
    var cdOffset = dv.getUint32(eocd + 16, true);
    var cdSize = dv.getUint32(eocd + 12, true);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
      throw new Error('不支持 ZIP64 格式');
    }
    var decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
    var entries = [];
    var p = cdOffset;
    var end = cdOffset + cdSize;
    for (var n = 0; n < count; n++) {
      if (p + 46 > bytes.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP 中央目录无效');
      var flags = dv.getUint16(p + 8, true);
      var method = dv.getUint16(p + 10, true);
      var compSize = dv.getUint32(p + 20, true);
      var uncompSize = dv.getUint32(p + 24, true);
      var nameLen = dv.getUint16(p + 28, true);
      var extraLen = dv.getUint16(p + 30, true);
      var commentLen = dv.getUint16(p + 32, true);
      var localOff = dv.getUint32(p + 42, true);
      var nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
      var name = decoder ? decoder.decode(nameBytes) : String.fromCharCode.apply(null, nameBytes);
      entries.push({
        path: name, method: method, compSize: compSize, size: uncompSize,
        localOff: localOff, flags: flags,
      });
      p += 46 + nameLen + extraLen + commentLen;
      if (p > end) break;
    }
    entries.forEach(function (e) {
      e.read = function () {
        try {
          var lo = e.localOff;
          if (dv.getUint32(lo, true) !== 0x04034b50) return Promise.reject(new Error('ZIP 本地头无效: ' + e.path));
          var nl = dv.getUint16(lo + 26, true);
          var el = dv.getUint16(lo + 28, true);
          var start = lo + 30 + nl + el;
          var raw = bytes.subarray(start, start + e.compSize);
          if (e.method === 0) return Promise.resolve(raw.slice());
          if (e.method !== 8) return Promise.reject(new Error('不支持的 ZIP 压缩方式: ' + e.method));
          if (typeof DecompressionStream !== 'undefined') {
            try {
              var ds = new DecompressionStream('deflate-raw');
              return new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer().then(function (buf) {
                return new Uint8Array(buf);
              }).catch(function () { return inflateRaw(raw); });
            } catch (e2) {}
          }
          try { return Promise.resolve(inflateRaw(raw)); } catch (e3) { return Promise.reject(e3); }
        } catch (err) { return Promise.reject(err); }
      };
    });
    return entries;
  }

  // ── 平台探测 ────────────────────────────────────────────────────────────
  function isNative() {
    try {
      if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function') {
        return !!window.Capacitor.isNativePlatform();
      }
      if (window.Capacitor && window.Capacitor.getPlatform) {
        return window.Capacitor.getPlatform() !== 'web';
      }
    } catch (e) {}
    return false;
  }
  function capPlugins() {
    var c = window.Capacitor || {};
    return {
      Filesystem: c.Plugins && c.Plugins.Filesystem,
      WebView: c.Plugins && c.Plugins.WebView,
      Shell: c.Plugins && c.Plugins.Shell,
    };
  }
  function shellPlugin() {
    var plugin = capPlugins().Shell;
    return plugin && typeof plugin.getShellState === 'function' ? plugin : null;
  }
  function hasNativeShell() {
    return isNative() && !!shellPlugin();
  }
  function nativeShellState() {
    var plugin = shellPlugin();
    if (!plugin) return Promise.resolve(null);
    return Promise.resolve(plugin.getShellState()).catch(function () { return null; });
  }

  // ── 元数据 ──────────────────────────────────────────────────────────────
  function getMeta() { return META; }
  function loadMeta() {
    if (META) return Promise.resolve(META);
    // 允许构建期把元数据内联到 <script id="boot-meta" type="application/json">
    try {
      var el = document.getElementById('boot-meta');
      if (el && el.textContent) {
        META = JSON.parse(el.textContent);
        return Promise.resolve(META);
      }
    } catch (e) {}
    return fetch('./boot-meta.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('读取 boot-meta.json 失败: HTTP ' + r.status);
      return r.json();
    }).then(function (m) {
      if (!m || !m.namespace) throw new Error('boot-meta.json 格式无效');
      META = m;
      return META;
    });
  }

  // ── Capacitor（Android M0）文件写入 ────────────────────────────────────
  function androidEnsureDir(dirPath, seen) {
    var plugins = capPlugins();
    if (!plugins.Filesystem) return Promise.resolve();
    return Promise.resolve(plugins.Filesystem.mkdir({
      path: dirPath, directory: 'DATA', recursive: true,
    })).catch(noop);
  }
  function androidWriteFile(shellVersion, path, bytes) {
    var plugins = capPlugins();
    if (!plugins.Filesystem) return Promise.reject(new Error('Filesystem 插件不可用'));
    var baseDir = 'shell/' + shellVersion;
    var parts = path.split('/');
    var dirs = [];
    for (var i = 1; i < parts.length; i++) {
      dirs.push(baseDir + '/' + parts.slice(0, i).join('/'));
    }
    var chain = Promise.resolve();
    dirs.forEach(function (d) {
      chain = chain.then(function () { return androidEnsureDir(d); });
    });
    // Capacitor Filesystem 未传 encoding 时按 base64 解码写入，必须传 base64 字符串
    var data = bytesToBase64(bytes);
    return chain.then(function () {
      return plugins.Filesystem.writeFile({
        path: baseDir + '/' + path, directory: 'DATA', data: data,
        encoding: 'base64', recursive: true,
      });
    });
  }
  function androidDirUri(shellVersion) {
    var plugins = capPlugins();
    if (!plugins.Filesystem) return Promise.resolve('');
    return Promise.resolve(plugins.Filesystem.getUri({
      path: 'shell/' + shellVersion, directory: 'DATA',
    })).then(function (res) {
      return String((res && res.uri) || '').replace(/^file:\/\//, '');
    }).catch(function () { return ''; });
  }
  function androidDirExists(shellVersion) {
    var plugins = capPlugins();
    if (!plugins.Filesystem) return Promise.resolve(false);
    return Promise.resolve(plugins.Filesystem.stat({
      path: 'shell/' + shellVersion, directory: 'DATA',
    })).then(function (res) { return !!(res && res.type === 'directory'); })
      .catch(function () { return false; });
  }
  function androidShellReady(shellVersion) {
    var plugins = capPlugins();
    if (!plugins.Filesystem) return Promise.resolve(false);
    // shell-meta.json 最后写入，存在即表示壳目录安装完整
    return Promise.resolve(plugins.Filesystem.stat({
      path: 'shell/' + shellVersion + '/shell-meta.json', directory: 'DATA',
    })).then(function (res) { return !!(res && res.type === 'file'); })
      .catch(function () { return false; });
  }
  function androidSetBase(path, persist) {
    var plugins = capPlugins();
    if (!plugins.WebView || typeof plugins.WebView.setServerBasePath !== 'function') {
      return Promise.reject(new Error('WebView 插件不可用'));
    }
    return Promise.resolve(plugins.WebView.setServerBasePath({ path: path })).then(function () {
      if (persist !== false && typeof plugins.WebView.persistServerBasePath === 'function') {
        return Promise.resolve(plugins.WebView.persistServerBasePath());
      }
    });
  }
  function androidResetToBoot() {
    var plugins = capPlugins();
    if (!plugins.WebView) return Promise.resolve();
    var chain = Promise.resolve();
    if (typeof plugins.WebView.setServerAssetPath === 'function') {
      chain = chain.then(function () {
        return Promise.resolve(plugins.WebView.setServerAssetPath({ path: 'public' }));
      });
    }
    if (typeof plugins.WebView.persistServerBasePath === 'function') {
      chain = chain.then(function () { return Promise.resolve(plugins.WebView.persistServerBasePath()); });
    }
    return chain;
  }

  // ── 虚拟路径 fetch ──────────────────────────────────────────────────────
  function fetchBytes(urls, onProgress, shouldAbort) {
    var list = Array.isArray(urls) ? urls.slice() : [urls];
    var lastErr = null;
    function tryNext(i) {
      if (i >= list.length) return Promise.reject(lastErr || new Error('没有可用的下载地址'));
      if (shouldAbort && shouldAbort()) {
        var ce = new Error('更新已取消'); ce.code = 'CANCELLED'; return Promise.reject(ce);
      }
      return fetch(list[i], { cache: 'no-store' }).then(function (r) {
        if (!r.ok) {
          var err = new Error('HTTP ' + r.status + ': ' + list[i]); err.status = r.status; throw err;
        }
        var total = parseInt((r.headers && r.headers.get && r.headers.get('Content-Length')) || '0', 10) || 0;
        if (!r.body || typeof r.body.getReader !== 'function') {
          return r.arrayBuffer().then(function (buf) {
            var b = new Uint8Array(buf);
            if (onProgress) onProgress(b.length, total || b.length);
            return b;
          });
        }
        var reader = r.body.getReader(), chunks = [], received = 0;
        function pump() {
          return reader.read().then(function (res) {
            if (shouldAbort && shouldAbort()) {
              try { reader.cancel(); } catch (e) {}
              var e2 = new Error('更新已取消'); e2.code = 'CANCELLED'; throw e2;
            }
            if (res.done) {
              var all = new Uint8Array(received), pos = 0;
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
        if (err && err.code === 'CANCELLED') throw err;
        lastErr = err;
        return tryNext(i + 1);
      });
    }
    return tryNext(0);
  }

  // ── 发布源与文件写入辅助 ────────────────────────────────────────────────
  function collectBases(meta) {
    var bases = [];
    ((meta && meta.remoteBaseUrls) || []).forEach(function (b) {
      if (b) bases.push(trimSlash(b));
    });
    bases.push('./');
    // PWA 引导壳可能部署在 /app/ 子目录，站点根的 shell/、content/ 在上一级
    bases.push('../');
    var out = [];
    bases.forEach(function (b) { if (out.indexOf(b) === -1) out.push(b); });
    return out;
  }
  function fetchCancelled() {
    var e = new Error('更新已取消');
    e.code = 'CANCELLED';
    return e;
  }
  function pwaShellBucket(shellVersion) { return 'cu-shell-' + shellVersion; }
  function writeShellFileWeb(shellVersion, rel, data) {
    if (typeof caches === 'undefined') return Promise.reject(new Error('Cache Storage 不可用'));
    return caches.open(pwaShellBucket(shellVersion)).then(function (cache) {
      return cache.put(pwaShellKey(rel), new Response(data, {
        headers: { 'Content-Type': mimeFor(rel) },
      }));
    });
  }
  function writeShellFile(shellVersion, rel, data) {
    if (isNative()) return androidWriteFile(shellVersion, rel, data);
    return writeShellFileWeb(shellVersion, rel, data);
  }
  function shellReady(shellVersion) {
    if (!shellVersion) return Promise.resolve(false);
    if (isNative()) return androidShellReady(shellVersion);
    if (typeof caches === 'undefined') return Promise.resolve(false);
    return caches.open(pwaShellBucket(shellVersion)).then(function (cache) {
      return cache.match(pwaShellKey('shell-meta.json'));
    }).then(function (hit) { return !!hit; }).catch(function () { return false; });
  }
  function shellMetadata(manifest, source) {
    return {
      schema: 1,
      namespace: (META || {}).namespace || (manifest && manifest.namespace) || '',
      shellVersion: manifest ? manifest.shellVersion : '',
      baseVersion: (META || {}).baseVersion || '',
      source: source || 'network',
      installedAt: Date.now(),
    };
  }

  // ── 种子安装 ────────────────────────────────────────────────────────────
  function verifySeed(bytes, desc, label) {
    if (!desc) return Promise.resolve();
    if (desc.size && bytes.length !== desc.size) {
      return Promise.reject(new Error(label + '大小校验失败'));
    }
    if (desc.sha256) {
      return sha256Hex(bytes).then(function (sha) {
        if (sha !== desc.sha256) throw new Error(label + 'SHA-256 校验失败');
      });
    }
    return Promise.resolve();
  }

  function installShellSeed(meta, opts) {
    opts = opts || {};
    meta = meta || META;
    if (!meta) return Promise.reject(new Error('缺少启动元数据'));
    var ver = meta.seedShellVersion;
    if (!ver) return Promise.reject(new Error('boot-meta 缺少 seedShellVersion'));
    if (isNative()) {
      var shell = shellPlugin();
      if (shell && typeof shell.installBundledSeeds === 'function') {
        return Promise.resolve(shell.installBundledSeeds({ kind: 'shell', force: !!opts.force }))
          .then(function (res) {
            var dir = (res && res.dir) || '';
            if (!dir) dir = '';
            writeLS(LS_CURRENT + '_installed', { shellVersion: (res && res.shellVersion) || ver, dir: dir });
            return {
              shellVersion: (res && res.shellVersion) || ver,
              dir: dir,
              files: (res && res.files) || 0,
              failed: 0,
              skipped: !!(res && res.skipped),
            };
          });
      }
      var exists = androidDirExists(ver);
      return exists.then(function (ok) {
        if (ok && !opts.force) return { shellVersion: ver, skipped: true };
        return fetchBytes(['./seed-shell.zip'], opts.onProgress, opts.shouldAbort).then(function (bytes) {
          return verifySeed(bytes, meta.seedShell, 'seed-shell.zip').then(function () {
            var entries = parseZip(bytes);
            var files = [];
            entries.forEach(function (e) {
              if (isDirEntry(e.path)) return;
              var rel = normalizeRelPath(e.path);
              files.push({ rel: rel, entry: e });
            });
            files.sort(function (a, b) { return a.rel < b.rel ? -1 : 1; });
            var done = 0, failed = 0;
            var chain = Promise.resolve();
            files.forEach(function (f) {
              chain = chain.then(function () {
                if (opts.shouldAbort && opts.shouldAbort()) throw new Error('更新已取消');
                return f.entry.read().then(function (data) {
                  return androidWriteFile(ver, f.rel, data);
                }).then(function () {
                  done++;
                  if (opts.onProgress) opts.onProgress({ phase: 'extract', shellVersion: ver, done: done, total: files.length, percent: Math.floor(done / files.length * 100) });
                }).catch(function (err) {
                  failed++;
                  throw err;
                });
              });
            });
            return chain.then(function () {
              return androidWriteFile(ver, 'shell-meta.json', bytesOfJson({
                schema: 1, namespace: meta.namespace, shellVersion: ver,
                baseVersion: meta.baseVersion, source: 'seed', installedAt: Date.now(),
              })).then(function () { return androidDirUri(ver); });
            }).then(function (dir) {
              writeLS(LS_CURRENT + '_installed', { shellVersion: ver, dir: dir });
              return { shellVersion: ver, dir: dir, files: files.length, failed: failed };
            });
          });
        });
      });
    }
    return installShellSeedWeb(meta, opts);
  }

  function bytesOfJson(obj) {
    return new TextEncoder().encode(JSON.stringify(obj));
  }

  function pwaShellCache(shellVersion) { return 'cu-shell-' + shellVersion; }
  function pwaShellKey(path) { return 'https://shell.local/' + String(path || '').replace(/^\/+/, ''); }

  function installShellSeedWeb(meta, opts) {
    opts = opts || {};
    if (typeof caches === 'undefined') return Promise.reject(new Error('Cache Storage 不可用'));
    var ver = meta.seedShellVersion;
    var bucket = pwaShellCache(ver);
    return caches.open(bucket).then(function (cache) {
      return cache.match(pwaShellKey('index.html')).then(function (hit) {
        if (hit && !opts.force) return { shellVersion: ver, skipped: true };
        return fetchBytes(['./seed-shell.zip'], opts.onProgress, opts.shouldAbort).then(function (bytes) {
          return verifySeed(bytes, meta.seedShell, 'seed-shell.zip').then(function () {
            var entries = parseZip(bytes);
            var files = entries.filter(function (e) { return !isDirEntry(e.path); });
            var done = 0;
            var chain = Promise.resolve();
            files.forEach(function (entry) {
              var rel = normalizeRelPath(entry.path);
              chain = chain.then(function () {
                if (opts.shouldAbort && opts.shouldAbort()) throw new Error('更新已取消');
                return entry.read().then(function (data) {
                  return cache.put(pwaShellKey(rel), new Response(data, {
                    headers: { 'Content-Type': mimeFor(rel), 'X-Cu-Sha256': '' },
                  }));
                }).then(function () {
                  done++;
                  if (opts.onProgress) opts.onProgress({ phase: 'extract', shellVersion: ver, done: done, total: files.length, percent: Math.floor(done / files.length * 100) });
                });
              });
            });
            return chain.then(function () {
              return cache.put(pwaShellKey('shell-meta.json'), new Response(JSON.stringify({
                schema: 1, namespace: meta.namespace, shellVersion: ver, baseVersion: meta.baseVersion,
                source: 'seed', installedAt: Date.now(),
              }), { headers: { 'Content-Type': 'application/json' } }));
            }).then(function () { return { shellVersion: ver, dir: bucket, files: files.length }; });
          });
        });
      });
    });
  }

  function installContentSeed(meta, opts) {
    opts = opts || {};
    meta = meta || META;
    if (!meta) return Promise.reject(new Error('缺少启动元数据'));
    if (typeof caches === 'undefined') return Promise.reject(new Error('Cache Storage 不可用'));
    var ns = meta.namespace;
    var seedVersion = meta.seedDataVersion || '';
    if (!opts.force && seedVersion) {
      // 已有已提交的内容版本（种子或之后的热更内容）时跳过，避免每次冷启动
      // 重复解压种子，更不能用旧种子覆盖用户已热更到的新内容
      return caches.open(CU_META_BUCKET_PREFIX + ns).then(function (cache) {
        return cache.match('https://cu.local/__meta__/' + encodeURIComponent('state'));
      }).then(function (res) { return res ? res.json() : null; }).then(function (state) {
        if (!state || !state.appliedVersion) return null;
        var bucket = CU_DATA_BUCKET_PREFIX + ns + '-' + state.appliedVersion;
        var exists = typeof caches.has === 'function' ? caches.has(bucket) : Promise.resolve(true);
        return exists.then(function (ok) {
          return ok ? { skipped: true, dataVersion: state.appliedVersion } : null;
        });
      }).catch(function () { return null; }).then(function (done) {
        if (done) return done;
        return doInstallContentSeed(meta, opts, ns, seedVersion);
      });
    }
    return doInstallContentSeed(meta, opts, ns, seedVersion);
  }

  function doInstallContentSeed(meta, opts, ns, seedVersion) {
    return fetchBytes(['./seed-content.zip'], opts.onProgress, opts.shouldAbort).then(function (bytes) {
      return verifySeed(bytes, meta.seedContent, 'seed-content.zip').then(function () {
        var entries = parseZip(bytes);
        var map = {};
        var chain = Promise.resolve();
        entries.forEach(function (entry) {
          if (isDirEntry(entry.path)) return;
          chain = chain.then(function () { return entry.read().then(function (data) { map[entry.path] = data; }); });
        });
        return chain.then(function () {
          // 内容种子内含 content/manifest.json 与 content/manifests/*（前缀以构建时 out_rel 为准）
          var textDec = new TextDecoder('utf-8');
          var manifestKey = Object.keys(map).filter(function (k) { return /(^|\/)manifest\.json$/.test(k) && /(^|\/)content\//.test(k); })[0]
            || Object.keys(map).filter(function (k) { return /(^|\/)manifest\.json$/.test(k); })[0];
          if (!manifestKey) throw new Error('内容种子缺少 manifest.json');
          var basePrefix = manifestKey.slice(0, manifestKey.lastIndexOf('manifest.json'));
          var manifest = JSON.parse(textDec.decode(map[manifestKey]));
          var dataVersion = manifest.dataVersion || seedVersion;
          if (seedVersion && dataVersion !== seedVersion) throw new Error('内容种子 dataVersion 与 boot-meta 不一致');
          var itemMetas = [];
          var itemsMap = {};
          (manifest.shards || []).forEach(function (shardDesc) {
            var sk = basePrefix + shardDesc.file;
            if (!map[sk]) throw new Error('内容种子缺少分片清单: ' + shardDesc.file);
            var shard = JSON.parse(textDec.decode(map[sk]));
            (shard.items || []).forEach(function (item) {
              var itemPath = normalizeRelPath(item.file || item.id);
              itemsMap[itemPath] = item;
              itemMetas.push({ path: itemPath, sha256: item.sha256 || '', size: item.size || 0 });
            });
          });
          var contentFiles = [];
          Object.keys(map).forEach(function (k) {
            if (k.indexOf(basePrefix) === 0) return;
            var rel;
            try { rel = normalizeRelPath(k); } catch (e) { return; }
            contentFiles.push({ rel: rel, data: map[k] });
          });
          contentFiles.sort(function (a, b) { return a.rel < b.rel ? -1 : 1; });
          var dataBucket = CU_DATA_BUCKET_PREFIX + ns + '-' + dataVersion;
          var metaBucket = CU_META_BUCKET_PREFIX + ns;
          return Promise.all([caches.open(dataBucket), caches.open(metaBucket)]).then(function (c) {
            var dataCache = c[0], metaCache = c[1];
            var chain2 = Promise.resolve();
            var done = 0;
            contentFiles.forEach(function (f) {
              chain2 = chain2.then(function () {
                if (opts.shouldAbort && opts.shouldAbort()) throw new Error('更新已取消');
                var im = itemsMap[f.rel] || {};
                return dataCache.put('https://cu.local/' + ns + '/' + f.rel, new Response(f.data, {
                  headers: { 'Content-Type': mimeFor(f.rel), 'X-Cu-Sha256': im.sha256 || '' },
                })).then(function () {
                  done++;
                  if (opts.onProgress) opts.onProgress({ phase: 'extract', shellVersion: dataVersion, done: done, total: contentFiles.length, percent: Math.floor(done / contentFiles.length * 100) });
                });
              });
            });
            return chain2.then(function () {
              var metaEntries = [];
              metaEntries.push(['manifest', manifest]);
              metaEntries.push(['index', { dataVersion: dataVersion, groups: {}, updatedAt: Date.now() }]);
              metaEntries.push(['state', {
                appliedVersion: dataVersion, appliedAt: Date.now(), checkedVersion: dataVersion,
              }]);
              itemMetas.forEach(function (it) {
                metaEntries.push(['item:' + it.path, {
                  sha256: it.sha256, size: it.size, dataVersion: dataVersion, updatedAt: Date.now(),
                }]);
              });
              var mc = Promise.resolve();
              metaEntries.forEach(function (kv) {
                mc = mc.then(function () {
                  var key = kv[0], value = kv[1];
                  try { localStorage.setItem('cu_meta_' + ns + '_' + key, JSON.stringify(value)); } catch (e) {}
                  return metaCache.put('https://cu.local/__meta__/' + encodeURIComponent(key), new Response(JSON.stringify(value), {
                    headers: { 'Content-Type': 'application/json' },
                  }));
                });
              });
              return mc;
            }).then(function () {
              return { dataVersion: dataVersion, files: contentFiles.length, bucket: dataBucket };
            });
          });
        });
      });
    });
  }

  // ── 激活 / 回退 ─────────────────────────────────────────────────────────
  function recordPending(shellVersion, previous, source) {
    var old = readLS(LS_PENDING, null) || {};
    writeLS(LS_PENDING, {
      shellVersion: shellVersion,
      previousVersion: previous && previous.shellVersion ? previous.shellVersion : '',
      previousDir: previous && previous.dir ? previous.dir : null,
      attempts: (old && old.shellVersion === shellVersion ? (old.attempts || 0) : 0) + 1,
      source: source || '',
      at: Date.now(),
    });
  }

  // 清理不再需要的旧应用壳（保留当前、上一版本与 pending 版本）
  function keepShellVersions() {
    var keep = [];
    [readLS(LS_CURRENT, null), readLS(LS_PREVIOUS, null), readLS(LS_PENDING, null)].forEach(function (x) {
      var v = x && x.shellVersion;
      if (v && keep.indexOf(v) === -1) keep.push(v);
    });
    return keep;
  }
  function cleanupShells() {
    var keep = keepShellVersions();
    if (isNative()) {
      var shell = shellPlugin();
      if (shell && typeof shell.cleanupShells === 'function') {
        return Promise.resolve(shell.cleanupShells({ keep: keep })).then(function (res) {
          return (res && res.removed) || [];
        }).catch(function () { return []; });
      }
      var plugins = capPlugins();
      if (!plugins.Filesystem || typeof plugins.Filesystem.readdir !== 'function') return Promise.resolve([]);
      return Promise.resolve(plugins.Filesystem.readdir({ path: 'shell', directory: 'DATA' })).then(function (res) {
        var dirs = ((res && res.files) || []).filter(function (f) {
          return f && f.type === 'directory' && keep.indexOf(f.name) === -1;
        }).map(function (f) { return f.name; });
        var removed = [];
        var chain = Promise.resolve();
        dirs.forEach(function (name) {
          chain = chain.then(function () {
            return Promise.resolve(plugins.Filesystem.rmdir({
              path: 'shell/' + name, directory: 'DATA', recursive: true,
            })).then(function () { removed.push(name); }).catch(noop);
          });
        });
        return chain.then(function () { return removed; });
      }).catch(function () { return []; });
    }
    if (typeof caches === 'undefined') return Promise.resolve([]);
    return caches.keys().then(function (names) {
      var removed = [];
      var chain = Promise.resolve();
      (names || []).forEach(function (name) {
        if (name.indexOf('cu-shell-') !== 0 || name === META_BUCKET) return;
        var ver = name.slice('cu-shell-'.length);
        if (keep.indexOf(ver) !== -1) return;
        chain = chain.then(function () {
          return caches.delete(name).then(function (ok) { if (ok) removed.push(ver); }).catch(noop);
        });
      });
      return chain.then(function () { return removed; });
    }).catch(function () { return []; });
  }

  function activate(shellVersion, opts) {
    opts = opts || {};
    var cur = readLS(LS_CURRENT, null);
    if (cur && cur.shellVersion && cur.shellVersion !== shellVersion) {
      writeLS(LS_PREVIOUS, cur);
    } else if (cur && cur.shellVersion === shellVersion) {
      /* 同版本重新激活：保持上一版本指针 */
    }
    var prev = readLS(LS_PREVIOUS, null);
    if (!opts.noPending) recordPending(shellVersion, prev, isNative() ? 'android' : 'web');
    if (isNative()) {
      var shell = shellPlugin();
      if (shell && typeof shell.activateShell === 'function') {
        return Promise.resolve(shell.activateShell({
          shellVersion: shellVersion,
          persist: opts.persist !== false,
          reload: opts.noReload !== true && opts.reload !== false,
        })).then(function (res) {
          var dir = (res && res.dir) || '';
          writeLS(LS_CURRENT, {
            shellVersion: shellVersion, dir: dir, baseVersion: META ? META.baseVersion : '',
            source: 'android', activatedAt: Date.now(),
          });
          return cleanupShells().then(function () {
            return { shellVersion: shellVersion, dir: dir };
          });
        });
      }
      return androidDirUri(shellVersion).then(function (dir) {
        if (!dir) throw new Error('无法取得应用壳目录');
        writeLS(LS_CURRENT, {
          shellVersion: shellVersion, dir: dir, baseVersion: META ? META.baseVersion : '', source: 'android', activatedAt: Date.now(),
        });
        return cleanupShells().then(function () {
          return androidSetBase(dir, opts.persist === true);
        }).then(function () {
          return { shellVersion: shellVersion, dir: dir };
        });
      });
    }
    // Web（PWA）
    var ver = shellVersion;
    var metaCacheOpen = typeof caches !== 'undefined' ? caches.open(META_BUCKET) : Promise.resolve(null);
    return metaCacheOpen.then(function (metaCache) {
      if (metaCache) {
        return metaCache.put(SHELL_META_KEY, new Response(JSON.stringify({
          schema: 1, current: ver, bucket: pwaShellCache(ver), updatedAt: Date.now(),
        }), { headers: { 'Content-Type': 'application/json' } }));
      }
    }).then(function () {
      writeLS(LS_CURRENT, {
        shellVersion: ver, dir: pwaShellCache(ver), baseVersion: META ? META.baseVersion : '', source: 'web', activatedAt: Date.now(),
      });
      var meta = readLS(LS_META, {}) || {};
      meta.current = ver; meta.bucket = pwaShellCache(ver); meta.updatedAt = Date.now();
      writeLS(LS_META, meta);
      return cleanupShells().then(function () {
        return { shellVersion: ver, dir: pwaShellCache(ver) };
      });
    });
  }

  function rollback(opts) {
    opts = opts || {};
    var prev = readLS(LS_PREVIOUS, null);
    removeLS(LS_PENDING);
    if (isNative()) {
      var shell = shellPlugin();
      if (shell && typeof shell.rollbackShell === 'function') {
        return Promise.resolve(shell.rollbackShell({
          reload: !opts.noReload && opts.reload !== false,
        })).then(function (res) {
          var ver = (res && res.shellVersion) || '';
          if (ver) {
            writeLS(LS_CURRENT, {
              shellVersion: ver, dir: prev && prev.dir ? prev.dir : '',
              baseVersion: META ? META.baseVersion : '', source: 'android', activatedAt: Date.now(),
            });
          } else {
            removeLS(LS_CURRENT);
          }
          return {
            shellVersion: ver,
            rolledBack: true,
            needsBootPage: !!(res && res.needsBootPage),
          };
        });
      }
      if (prev && prev.shellVersion && prev.dir) {
        writeLS(LS_CURRENT, prev);
        if (opts.noReload) return Promise.resolve({ shellVersion: prev.shellVersion, rolledBack: true });
        return androidSetBase(prev.dir, opts.persist === true).then(function () { return { shellVersion: prev.shellVersion, rolledBack: true }; });
      }
      removeLS(LS_CURRENT);
      if (opts.noReload) return Promise.resolve({ shellVersion: '', rolledBack: true });
      return androidResetToBoot().then(function () { return { shellVersion: '', rolledBack: true }; });
    }
    if (prev && prev.shellVersion) {
      var ver = prev.shellVersion;
      var pPrev = (typeof caches !== 'undefined') ? caches.open(META_BUCKET).then(function (cache) {
          return cache.put(SHELL_META_KEY, new Response(JSON.stringify({ schema: 1, current: ver, bucket: pwaShellCache(ver), updatedAt: Date.now() }), { headers: { 'Content-Type': 'application/json' } }));
        }) : Promise.resolve();
      return pPrev.then(function () {
        writeLS(LS_CURRENT, prev);
        return { shellVersion: ver, rolledBack: true };
      });
    }
    removeLS(LS_CURRENT);
    var pClear = (typeof caches !== 'undefined') ? caches.open(META_BUCKET).then(function (cache) {
      return cache.delete(SHELL_META_KEY);
    }) : Promise.resolve();
    return pClear.then(function () { return { shellVersion: '', rolledBack: true }; });
  }

  function markBootOk() {
    var shell = shellPlugin();
    if (shell && typeof shell.markBootOk === 'function') {
      try { shell.markBootOk(); } catch (e) {}
    }
    // 只清理当前运行壳对应的 pending；旧壳页面慢启动时不能清掉新壳的守卫标记
    var pending = readLS(LS_PENDING, null);
    var cur = readLS(LS_CURRENT, null);
    var curVer = cur && cur.shellVersion ? cur.shellVersion : '';
    if (!pending || !pending.shellVersion || (curVer && pending.shellVersion === curVer)) {
      removeLS(LS_PENDING);
    }
    return Promise.resolve(true);
  }

  // ── 网络检查（最小核心）：发布壳清单差异判断 ──────────────────────────
  function currentVersion() {
    var cur = readLS(LS_CURRENT, null);
    return cur && cur.shellVersion ? cur.shellVersion : '';
  }
  function compareVersion(a, b) {
    var pa = String(a || '0').split('.').map(function (n) { return parseInt(n, 10) || 0; });
    var pb = String(b || '0').split('.').map(function (n) { return parseInt(n, 10) || 0; });
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) { var x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x < y ? -1 : 1; }
    return 0;
  }
  function check(opts) {
    opts = opts || {};
    return loadMeta().then(function (meta) {
      var bases = collectBases(meta);
      return fetchBytes(bases.map(function (b) { return joinUrl(b, 'shell/release.json'); }), null, opts.shouldAbort).then(function (bytes) {
        var release = JSON.parse(decodeText(bytes));
        if (!release || release.schema !== 1 || !release.shellVersion || !release.manifest) throw new Error('shell/release.json 格式无效');
        if (release.platforms && release.platforms.indexOf(isNative() ? 'android' : 'web') === -1) {
          return { needUpdate: false, baseOk: false, reason: '平台不支持' };
        }
        if (release.minBaseVersion && compareVersion(meta.baseVersion || '0', release.minBaseVersion) < 0) {
          return { needUpdate: false, baseOk: false, reason: '需要更新 App 基础包' };
        }
        var caps = meta.capabilities || [];
        var req = release.requiredCapabilities || [];
        for (var i = 0; i < req.length; i++) {
          if (caps.indexOf(req[i]) === -1) return { needUpdate: false, baseOk: false, reason: '缺少能力 ' + req[i] + '，需要更新 App 基础包' };
        }
        var mdesc = release.manifest;
        return fetchBytes(bases.map(function (b) { return joinUrl(b, mdesc.file); }), null, opts.shouldAbort).then(function (mbytes) {
          if (mdesc.size && mbytes.length !== mdesc.size) throw new Error('shell/manifest.json 大小校验失败');
          return sha256Hex(mbytes).then(function (sha) {
            if (mdesc.sha256 && sha !== mdesc.sha256) throw new Error('shell/manifest.json SHA-256 校验失败');
            var manifest = JSON.parse(decodeText(mbytes));
            if (!manifest || manifest.schema !== 1 || manifest.shellVersion !== release.shellVersion) {
              throw new Error('shell/manifest.json 格式无效');
            }
            var cur = currentVersion();
            return {
              needUpdate: release.shellVersion !== cur, baseOk: true,
              shellVersion: release.shellVersion, currentVersion: cur,
              release: release, manifest: manifest, bases: bases,
            };
          });
        });
      });
    });
  }

  // ── 全量壳安装（release → manifest → pack 哈希链，逐文件校验后写入版本目录/桶）──
  function install(plan, opts) {
    opts = opts || {};
    return loadMeta().then(function (meta) {
      if (!plan || !plan.release || !plan.manifest) throw new Error('无效的更新计划');
      if (!plan.needUpdate) return { skipped: true, shellVersion: plan.shellVersion };
      var release = plan.release, manifest = plan.manifest, ver = release.shellVersion;
      var bases = plan.bases || collectBases(meta);
      var pdesc = release.pack;
      if (!pdesc || !pdesc.file) throw new Error('发布清单缺少全量包 pack');
      var urls = bases.map(function (b) { return joinUrl(b, pdesc.file); });
      return fetchBytes(urls, function (done, total) {
        if (opts.onProgress) opts.onProgress({ phase: 'download', shellVersion: ver, done: done, total: total, percent: total ? Math.floor(done / total * 100) : 0 });
      }, opts.shouldAbort).then(function (bytes) {
        if (pdesc.size && bytes.length !== pdesc.size) throw new Error('应用壳包大小校验失败');
        return sha256Hex(bytes).then(function (sha) {
          if (pdesc.sha256 && sha !== pdesc.sha256) throw new Error('应用壳包 SHA-256 校验失败');
          return bytes;
        });
      }).then(function (bytes) {
        var entries = parseZip(bytes);
        var expected = {};
        (manifest.files || []).forEach(function (f) { expected[f.path] = f; });
        var list = [], seen = {};
        entries.forEach(function (e) {
          if (isDirEntry(e.path)) return;
          var rel = normalizeRelPath(e.path);
          if (!expected[rel]) throw new Error('应用壳包含清单外文件: ' + rel);
          if (seen[rel]) throw new Error('应用壳包含重复文件: ' + rel);
          seen[rel] = 1;
          list.push({ rel: rel, entry: e, desc: expected[rel] });
        });
        if (list.length !== (manifest.files || []).length) {
          throw new Error('应用壳包文件数与 manifest 不一致');
        }
        list.sort(function (a, b) { return a.rel < b.rel ? -1 : 1; });
        var done = 0, chain = Promise.resolve();
        list.forEach(function (f) {
          chain = chain.then(function () {
            if (opts.shouldAbort && opts.shouldAbort()) throw fetchCancelled();
            return f.entry.read().then(function (data) {
              if (f.desc.size && data.length !== f.desc.size) throw new Error('文件大小校验失败: ' + f.rel);
              return sha256Hex(data).then(function (sha) {
                if (f.desc.sha256 && sha !== f.desc.sha256) throw new Error('文件 SHA-256 校验失败: ' + f.rel);
                return writeShellFile(ver, f.rel, data);
              });
            }).then(function () {
              done++;
              if (opts.onProgress) opts.onProgress({ phase: 'extract', shellVersion: ver, done: done, total: list.length, percent: Math.floor(done / list.length * 100) });
            });
          });
        });
        return chain.then(function () {
          // 完成标记最后写入：存在即表示该版本壳完整
          var metaBytes = new TextEncoder().encode(JSON.stringify(shellMetadata(manifest, 'network')));
          if (isNative()) return androidWriteFile(ver, 'shell-meta.json', metaBytes);
          return caches.open(pwaShellBucket(ver)).then(function (cache) {
            return cache.put(pwaShellKey('shell-meta.json'), new Response(metaBytes, {
              headers: { 'Content-Type': 'application/json' },
            }));
          });
        }).then(function () {
          return { shellVersion: ver, files: list.length };
        });
      });
    });
  }

  // ── 对外挂载 ────────────────────────────────────────────────────────────
  window.CXBootstrap = {
    getVersion: function () { return '1.0.0'; },
    getBaseVersion: function () { return (META || {}).baseVersion || ''; },
    get baseVersion() { return (META || {}).baseVersion || ''; },
    get capabilities() { return (META || {}).capabilities || []; },
    getCurrentShellVersion: currentVersion,
    getMeta: getMeta,
    markBootOk: markBootOk,
    installSeed: installShellSeed,
    installContentSeed: installContentSeed,
    rollback: rollback,
    isNative: isNative,
    shellReady: shellReady,
  };
  window.ShellUpdater = {
    loadMeta: loadMeta,
    isNative: isNative,
    hasNativeShell: hasNativeShell,
    nativeState: nativeShellState,
    shellReady: shellReady,
    _inflateRaw: inflateRaw,
    check: check,
    cleanup: cleanupShells,
    install: install,
    installSeed: function (opts) { return loadMeta().then(function (meta) { return installShellSeed(meta, opts); }); },
    installContentSeed: function (opts) { return loadMeta().then(function (meta) { return installContentSeed(meta, opts); }); },
    activate: function (opts) {
      opts = opts || {};
      return loadMeta().then(function () {
        var v = opts.shellVersion || (readLS(LS_PENDING, null) || {}).shellVersion || currentVersion();
        if (!v) throw new Error('没有待激活的应用壳版本');
        return activate(v, opts);
      });
    },
    rollback: rollback,
    markBootOk: markBootOk,
    getState: function () {
      return loadMeta().then(function (meta) {
        return {
          namespace: (meta || {}).namespace || '',
          current: readLS(LS_CURRENT, null),
          previous: readLS(LS_PREVIOUS, null),
          pending: readLS(LS_PENDING, null),
          meta: meta,
        };
      });
    },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = window.ShellUpdater;
})();
