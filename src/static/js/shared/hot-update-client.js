/*
 * 热更客户端（四端共享，同哈希副本）
 *
 * 职责：
 *   1. 内容热更：包装 window.fetch，把内容资产请求交给 ContentUpdate 的活动版本桶，
 *      后台按 release 检查并应用新内容；
 *   2. 应用壳热更：用 ShellUpdate 检查 shell/release.json，下载安装并激活新应用壳。
 *
 * 配置由 scripts/build_boot_shell.py 在构建时注入 window.__CX_HOT_UPDATE__：
 *   { namespace, baseUrls, contentReleasePath, shellReleasePath }
 */
(function () {
  'use strict';

  var VERSION = '1.0.0';
  var cfg = (typeof window !== 'undefined' && window.__CX_HOT_UPDATE__) || null;
  if (!cfg || !cfg.namespace) return;
  if (window.__CX_HOT_UPDATE_CLIENT__) return;

  function baseUrls() {
    var urls = (cfg.baseUrls || []).slice();
    function add(u) {
      if (u && typeof u === 'string' && urls.indexOf(u) === -1) urls.push(u);
    }
    try {
      var s = window.CX_SERVERS;
      if (s) {
        if (Array.isArray(s.cloudflare)) s.cloudflare.forEach(add);
        else add(s.cloudflare);
        add(s.appPages);
      }
    } catch (e) {}
    if (!urls.length) urls.push('./');
    // PWA：远端全部不可用时回退同源站点根（部署根有 content/、shell/）
    try {
      var native = window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' &&
        window.Capacitor.isNativePlatform();
      if (!native && window.location && window.location.origin) {
        add(window.location.origin + '/');
      }
    } catch (e) {}
    return urls;
  }

  var content = null;
  var shell = null;
  var assets = Object.create(null);
  var assetsReady = false;
  var assetsPromise = null;
  var disabled = false;
  var STATS_KEY = 'cu_hot_stats_v1';
  var STATS_DAY_TZ_MS = 8 * 3600 * 1000; // 与 usage-stats 默认统计时区（UTC+8）一致

  // 轻量观测计数（本地持久化，供排查/上报使用）；累计计数 + 当日计数两套，
  // 上报服务端时只发当日计数（按统计日归属），避免跨天累计重复。
  function statsDay(now) {
    var shifted = new Date(now + STATS_DAY_TZ_MS);
    var y = shifted.getUTCFullYear();
    var m = shifted.getUTCMonth() + 1;
    var d = shifted.getUTCDate();
    return {
      key: y + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d,
      ts: Date.UTC(y, m - 1, d) - STATS_DAY_TZ_MS
    };
  }
  function ensureStatsDay(s, now) {
    var day = statsDay(now);
    if (s.dayKey !== day.key || !s.dayCounters || typeof s.dayCounters !== 'object') {
      s.dayKey = day.key;
      s.dayTs = day.ts;
      s.dayCounters = {};
    }
    return s;
  }
  function readStats() {
    try {
      var raw = window.localStorage.getItem(STATS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function writeStats(s) {
    try { window.localStorage.setItem(STATS_KEY, JSON.stringify(s)); } catch (e) {}
  }
  function emitHotStats(s) {
    try {
      var c = s.dayCounters || {};
      var pending = null;
      try {
        pending = JSON.parse(window.localStorage.getItem('cu_shell_pending') || 'null');
      } catch (ex) {}
      var snapshot = {
        day_ts: s.dayTs,
        content_checks: Number(c.contentChecks) || 0,
        content_updates: Number(c.contentUpdates) || 0,
        content_failures: Number(c.contentFailures) || 0,
        shell_checks: Number(c.shellChecks) || 0,
        shell_installs: Number(c.shellInstalls) || 0,
        shell_failures: Number(c.shellFailures) || 0,
        shell_rollbacks: Number(c.shellRollbacks) || 0,
        shell_version: typeof s.lastShellVersion === 'string' ? s.lastShellVersion : '',
        content_version: typeof s.lastContentVersion === 'string' ? s.lastContentVersion : '',
        storage_bytes: Math.max(0, Math.round(Number(s.storageBytes) || 0)),
        shell_pending: pending ? 1 : 0
      };
      if (typeof window.CX_HOT_STATS_REPORT === 'function') window.CX_HOT_STATS_REPORT(snapshot);
      else if (window.CXUsage && typeof window.CXUsage.reportHotStats === 'function') {
        window.CXUsage.reportHotStats(snapshot);
      }
    } catch (e) {}
  }
  function bumpStat(key, by) {
    var s = readStats();
    var now = Date.now();
    ensureStatsDay(s, now);
    s[key] = (Number(s[key]) || 0) + (by === undefined ? 1 : by);
    s.dayCounters[key] = (Number(s.dayCounters[key]) || 0) + (by === undefined ? 1 : by);
    s.updatedAt = now;
    writeStats(s);
    emitHotStats(s);
    return s;
  }
  function setStat(key, value) {
    var s = readStats();
    ensureStatsDay(s, Date.now());
    s[key] = value;
    s.updatedAt = Date.now();
    writeStats(s);
    emitHotStats(s);
    return s;
  }
  function refreshStorageBytes() {
    try {
      var storage = window.navigator && window.navigator.storage;
      if (!storage || typeof storage.estimate !== 'function') return;
      storage.estimate().then(function (estimate) {
        var used = estimate && Number(estimate.usage);
        if (used && used > 0) setStat('storageBytes', Math.round(used));
      }).catch(function () {});
    } catch (e) {}
  }
  function hotDisabled() {
    if (disabled) return true;
    try {
      if (window.__CX_HOT_UPDATE_DISABLED__ === true) return true;
      if (window.localStorage.getItem('cu_hot_update_disabled') === '1') return true;
    } catch (e) {}
    return cfg.enabled === false;
  }
  function recordEvents() {
    if (typeof document === 'undefined' || !document.addEventListener) return;
    document.addEventListener('cu:checked', function (e) {
      bumpStat('contentChecks');
      try {
        var d = e && e.detail || {};
        if (d.needUpdate !== true && d.dataVersion) setStat('lastContentVersion', d.dataVersion);
      } catch (ex) {}
    });
    document.addEventListener('cu:updated', function (e) {
      bumpStat('contentUpdates');
      try {
        var v = e && e.detail && (e.detail.dataVersion || e.detail.appliedVersion);
        if (v) setStat('lastContentVersion', v);
      } catch (ex) {}
    });
    document.addEventListener('cu:failed', function () { bumpStat('contentFailures'); });
    document.addEventListener('su:checked', function (e) {
      bumpStat('shellChecks');
      try {
        var d = e && e.detail || {};
        var v = d.currentVersion || (d.needUpdate !== true ? d.shellVersion : '');
        if (v) setStat('lastShellVersion', v);
      } catch (ex) {}
    });
    document.addEventListener('su:installed', function (e) {
      bumpStat('shellInstalls');
      try {
        var v = e && e.detail && e.detail.shellVersion;
        if (v) setStat('lastShellVersion', v);
      } catch (ex) {}
    });
    document.addEventListener('su:failed', function () { bumpStat('shellFailures'); });
    document.addEventListener('su:rolled-back', function (e) {
      bumpStat('shellRollbacks');
      try {
        var prev = e && e.detail && e.detail.previous;
        if (prev && prev.shellVersion) setStat('lastShellVersion', prev.shellVersion);
      } catch (ex) {}
    });
  }

  function refreshAssets() {
    if (!content || !content.storage || typeof content.storage.listAssets !== 'function') {
      assetsReady = true;
      return Promise.resolve();
    }
    return content.storage.listAssets().then(function (list) {
      var next = Object.create(null);
      (list || []).forEach(function (p) { next[p] = true; });
      assets = next;
      assetsReady = true;
    }).catch(function () { assetsReady = true; });
  }

  function rootDir() {
    var p = (window.location && window.location.pathname) || '/';
    if (/\/$/.test(p)) return p;
    return p.replace(/[^/]*$/, '');
  }

  function lookupAsset(url) {
    try {
      var u = new URL(url, window.location.href);
      if (u.origin !== window.location.origin) return '';
      var path = u.pathname.replace(/^\/+/, '');
      var dir = rootDir().replace(/^\/+/, '');
      var candidates = [path];
      if (dir && path.indexOf(dir) === 0) candidates.push(path.slice(dir.length));
      // 兼容 PWA 引导路径 /app/run/
      var m = /^(?:.*\/)?(?:run|app\/run)\/(.+)$/.exec(path);
      if (m) candidates.push(m[1]);
      for (var i = 0; i < candidates.length; i++) {
        var rel = candidates[i].replace(/^\/+/, '');
        if (rel && assets[rel]) return rel;
      }
    } catch (e) {}
    return '';
  }

  function contentType(rel) {
    if (/\.json$/i.test(rel)) return 'application/json; charset=utf-8';
    if (/\.js$/i.test(rel)) return 'application/javascript; charset=utf-8';
    if (/\.css$/i.test(rel)) return 'text/css; charset=utf-8';
    if (/\.html?$/i.test(rel)) return 'text/html; charset=utf-8';
    if (/\.(png|jpe?g|webp|gif|svg)$/i.test(rel)) return '';
    return 'application/octet-stream';
  }

  function serveAsset(rel) {
    return content.ready().then(function () {
      return content.storage.getAsset(rel);
    }).then(function (bytes) {
      if (!bytes) return null;
      var headers = { 'X-CX-Hot-Update': 'content' };
      var ct = contentType(rel);
      if (ct) headers['Content-Type'] = ct;
      return new Response(bytes, { status: 200, statusText: 'OK', headers: headers });
    });
  }

  function installFetch() {
    if (typeof window.fetch !== 'function' || window.fetch.__cxHotWrapped) return;
    var nativeFetch = window.fetch.bind(window);
    function wrapped(input, init) {
      var method = (init && init.method) || (input && input.method) || 'GET';
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      if (!content || (method !== 'GET' && method !== 'HEAD')) return nativeFetch(input, init);
      var wait = assetsReady ? Promise.resolve() : (assetsPromise || Promise.resolve());
      return wait.then(function () {
        var rel = lookupAsset(url);
        if (!rel) return nativeFetch(input, init);
        return serveAsset(rel).then(function (res) {
          return res || nativeFetch(input, init);
        }).catch(function () { return nativeFetch(input, init); });
      });
    }
    wrapped.__cxHotWrapped = true;
    window.fetch = wrapped;
  }

  function refreshContent() {
    if (hotDisabled() || disabled) return Promise.resolve(null);
    if (!content) return Promise.resolve(null);
    return content.ready().then(function () { return refreshAssets(); }).then(function () {
      return content.check({ auto: true });
    }).then(function (plan) {
      if (!plan || !plan.needUpdate) return null;
      if (!plan.toDownload || !plan.toDownload.length) return null;
      return content.apply(plan, { background: true, concurrency: 3 }).catch(function (err) {
        if (window.console) console.warn('[HotUpdate] 内容更新失败', (err && err.message) || err);
        bumpStat('contentFailures');
        return null;
      }).then(function (res) {
        // 清理未被引用的旧内容版本桶，避免缓存无限增长（至少保留当前版本与种子）
        try { if (content && typeof content.cleanup === 'function') content.cleanup(); } catch (e) {}
        refreshStorageBytes();
        return res;
      });
    }).catch(function () { return null; });
  }

  function checkShell() {
    if (hotDisabled() || disabled) return Promise.resolve(null);
    if (!shell) return Promise.resolve(null);
    return shell.check({ auto: true }).then(function (plan) {
      if (!plan || !plan.needUpdate || !plan.shellVersion) return null;
      return shell.install(plan, {}).then(function () {
        // 原生持久化 serverBasePath，冷启动由 ShellPlugin.prepareBoot 做启动守卫；
        // Web 适配器忽略 persist，由引导页/引导 SW 按桶激活。
        return shell.activate({ shellVersion: plan.shellVersion, persist: true });
      }).catch(function (err) {
        if (window.console) console.warn('[HotUpdate] 应用壳更新失败', (err && err.message) || err);
        bumpStat('shellFailures');
        return null;
      });
    }).catch(function () { return null; });
  }

  function isBootContainer() {
    try {
      if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' &&
          window.Capacitor.isNativePlatform()) return true;
      var p = (window.location && window.location.pathname) || '';
      // PWA 引导壳把应用壳挂在 /run/（或 /app/run/），业务 SW 会抢占更深的
      // scope 并缓存旧壳文件，导致壳热更 reload 后仍加载旧壳，这里直接抑制注册。
      if (/(?:^|\/)run(?:\/|$)/.test(p)) return true;
    } catch (e) {}
    return false;
  }

  function suppressBusinessSW() {
    if (!isBootContainer()) return;
    try {
      if (window.navigator && window.navigator.serviceWorker) {
        window.navigator.serviceWorker.register = function () {
          return Promise.resolve({ __cxBootSuppressed: true });
        };
      }
    } catch (e) {}
  }

  var bootOkScheduled = false;

  // 仅在热更容器（应用壳）内、页面加载完成且没有未捕获错误时才清 pending；
  // 启动失败时保留 pending，让下次冷启动由启动壳回退到上一版本。
  function scheduleMarkBootOk() {
    if (!shell || !isBootContainer() || bootOkScheduled) return;
    bootOkScheduled = true;
    var failed = false;
    try {
      window.addEventListener('error', function (e) {
        if (e && (e.error || e.message)) failed = true;
      });
      window.addEventListener('unhandledrejection', function () { failed = true; });
    } catch (e) {}
    function done() {
      if (failed) return;
      try { shell.markBootOk(); } catch (e) {}
    }
    function arm() { setTimeout(done, 1000); }
    try {
      if (document.readyState === 'complete') arm();
      else window.addEventListener('load', arm);
    } catch (e) { arm(); }
  }

  // 根站（旧全量页）预先注册引导 SW，确保新安装的 PWA 离线启动时
  // /app/ 引导页已在缓存中；引导容器内由 boot.js 自行注册。
  function registerBootSW() {
    if (isBootContainer()) return;
    try {
      var sw = window.navigator && window.navigator.serviceWorker;
      if (!sw || typeof sw.register !== 'function') return;
      var base = (typeof document !== 'undefined' && document.baseURI) || window.location.href;
      var appRoot = new URL('./app/', base).href;
      if (window.location.href.indexOf(appRoot) === 0) return;
      sw.register(new URL('./app/sw.js', base).href, { scope: appRoot }).catch(function () {});
    } catch (e) {}
  }

  function init() {
    window.__CX_HOT_CONTAINER__ = isBootContainer();
    disabled = hotDisabled();
    recordEvents();
    if (disabled) {
      try {
        window.__CX_HOT_UPDATE__ = window.__CX_HOT_UPDATE__ || {};
        window.__CX_HOT_UPDATE__.disabled = true;
      } catch (e) {}
    }
    suppressBusinessSW();
    registerBootSW();
    try {
      if (typeof window.ContentUpdate === 'function') {
        content = new window.ContentUpdate({
          namespace: cfg.namespace,
          baseUrls: baseUrls(),
          releasePath: cfg.contentReleasePath || 'content/release.json',
          verify: true,
          throttleMs: cfg.checkIntervalMs || 6 * 3600 * 1000,
        });
      }
      if (typeof window.ShellUpdate === 'function') {
        shell = new window.ShellUpdate({
          namespace: cfg.namespace,
          baseUrls: baseUrls(),
          releasePath: cfg.shellReleasePath || 'shell/release.json',
          verify: true,
          throttleMs: cfg.checkIntervalMs || 6 * 3600 * 1000,
        });
      }
    } catch (e) {
      if (window.console) console.warn('[HotUpdate] 初始化失败', e);
    }
    // 应用壳在首屏真正加载完成且没有未捕获错误后才确认启动成功，
    // 避免应用外壳 JS 崩溃却立刻清掉 pending 导致回退守卫失效。
    scheduleMarkBootOk();
    if (content) {
      assetsPromise = content.ready().then(function () {
        try {
          var status = typeof content.getStatus === 'function' ? content.getStatus() : null;
          var current = status && status.dataVersion;
          if (current) setStat('lastContentVersion', current);
        } catch (e) {}
        return refreshAssets();
      });
    }
    if (shell && typeof shell.getState === 'function') {
      try {
        Promise.resolve(shell.getState()).then(function (st) {
          if (st && st.currentVersion) setStat('lastShellVersion', st.currentVersion);
        }).catch(function () {});
      } catch (e) {}
    }
    installFetch();
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('cu:updated', function () { refreshAssets(); });
    }
    // 延后检查，避免抢占首屏数据请求
    if (!disabled) {
      setTimeout(function () { refreshContent(); }, 1200);
      setTimeout(function () { checkShell(); }, 2500);
      setTimeout(function () { refreshStorageBytes(); }, 3000);
    }
    window.CXHotUpdate = {
      version: VERSION,
      content: content,
      shell: shell,
      disabled: disabled,
      isBootContainer: isBootContainer,
      refreshContent: refreshContent,
      checkShell: checkShell,
      getStats: function () {
        var s = readStats();
        s.pendingShell = (function () {
          try { return JSON.parse(window.localStorage.getItem('cu_shell_pending') || 'null'); } catch (e) { return null; }
        })();
        return s;
      },
    };
  }

  window.__CX_HOT_UPDATE_CLIENT__ = true;
  init();
})();
