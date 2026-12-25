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

  // ── 统一检查更新（整包 / 应用壳 / 内容） ────────────────────────────
  // 自动检查只做“检查 + 提示”，不静默下载应用壳/内容；用户确认后才安装或
  // 激活。检查阶段只请求三个 release 级清单（content/shell/version.json），
  // 且由统一节流键控制频率，减少请求量。
  var CHECK_INTERVAL_MS = cfg.checkIntervalMs || 6 * 3600 * 1000;
  var AUTO_CHECK_KEY = 'cu_hot_auto_last_check';
  var DISMISS_KEY = 'cu_hot_prompt_dismissed';
  var autoTimer = null;
  var checkPromise = null;
  var lastCheckResult = null;

  function readLSValue(key) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function writeLSValue(key, value) {
    try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  function autoCheckEnabled() {
    try {
      var ls = window.localStorage;
      if (cfg.namespace === 'sg') return ls.getItem('cx_auto_check_update') !== '0';
      if (cfg.namespace === 'bible' || cfg.namespace === 'cx') {
        return ls.getItem('cx_auto_check_update') === '1';
      }
      if (cfg.namespace === 'books') return ls.getItem('bk_auto_check_update') === '1';
    } catch (e) {}
    return true;
  }

  function compareVersions(a, b) {
    try {
      if (window.ShellUpdate && typeof window.ShellUpdate.compareVersion === 'function') {
        return window.ShellUpdate.compareVersion(a, b);
      }
    } catch (e) {}
    var pa = String(a || '').replace(/^v/i, '').split('.');
    var pb = String(b || '').replace(/^v/i, '').split('.');
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var na = parseInt(pa[i] || '0', 10) || 0;
      var nb = parseInt(pb[i] || '0', 10) || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  function currentBaseVersion() {
    try {
      if (window.CXBootstrap && window.CXBootstrap.baseVersion) return String(window.CXBootstrap.baseVersion);
    } catch (e) {}
    try {
      if (window.ShellUpdate && typeof window.ShellUpdate.currentBaseVersion === 'function') {
        return window.ShellUpdate.currentBaseVersion();
      }
    } catch (e) {}
    try {
      var cur = JSON.parse(window.localStorage.getItem('cu_shell_current') || 'null');
      if (cur && cur.baseVersion) return String(cur.baseVersion);
    } catch (e) {}
    return '1.0.0';
  }

  function fetchBaseVersion() {
    var urls = baseUrls().map(function (b) {
      return String(b).replace(/\/+$/, '') + '/version.json?t=' + Date.now();
    });
    if (!urls.length) return Promise.reject(new Error('无可用服务器'));
    function fetchOne(url) {
      var opts = { cache: 'no-cache' };
      var ctrl = null;
      var timer = null;
      try {
        if (typeof AbortController === 'function') {
          ctrl = new AbortController();
          opts.signal = ctrl.signal;
          timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 8000);
        }
      } catch (e) {}
      return fetch(url, opts).then(function (r) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
        return r.json();
      }).then(function (data) {
        if (!data || typeof data !== 'object') throw new Error('version.json 格式无效');
        return { remote: data, url: url };
      }).catch(function (err) {
        if (timer) { clearTimeout(timer); timer = null; }
        throw err;
      });
    }
    var tasks = urls.map(fetchOne);
    if (typeof Promise.any === 'function') return Promise.any(tasks);
    return new Promise(function (resolve, reject) {
      var left = tasks.length;
      var lastErr = null;
      if (!left) { reject(new Error('无可用服务器')); return; }
      tasks.forEach(function (p) {
        p.then(resolve).catch(function (err) {
          lastErr = err;
          left--;
          if (left === 0) reject(lastErr || new Error('无法获取版本信息'));
        });
      });
    });
  }

  function applyBaseConfig(data) {
    if (!data || typeof data !== 'object') return;
    try { if (window.CX && typeof window.CX.applySponsorState === 'function') window.CX.applySponsorState(data); } catch (e) {}
    try { if (window.BK && typeof window.BK.applySponsorState === 'function') window.BK.applySponsorState(data); } catch (e) {}
    try {
      if (window.CXUsage && typeof window.CXUsage.applyUsageStatsConfig === 'function') {
        window.CXUsage.applyUsageStatsConfig(window.CX_SERVERS || null, data);
      }
    } catch (e) {}
  }

  function probeUpdates() {
    if (checkPromise) return checkPromise;
    var contentPlan = null;
    var shellPlan = null;
    var baseRemote = null;
    var anyOk = false;
    var tasks = [];
    if (content) {
      tasks.push(content.check({ auto: false, releaseOnly: true }).then(function (plan) {
        contentPlan = plan;
        anyOk = true;
      }).catch(function (err) {
        if (window.console) console.warn('[HotUpdate] 内容检查失败', (err && err.message) || err);
      }));
    }
    if (shell) {
      tasks.push(shell.check({ auto: false, releaseOnly: true, force: true }).then(function (plan) {
        shellPlan = plan;
        anyOk = true;
      }).catch(function (err) {
        if (window.console) console.warn('[HotUpdate] 应用壳检查失败', (err && err.message) || err);
      }));
    }
    tasks.push(fetchBaseVersion().then(function (res) {
      baseRemote = res;
      anyOk = true;
    }).catch(function (err) {
      if (window.console) console.warn('[HotUpdate] 安装包版本检查失败', (err && err.message) || err);
    }));
    checkPromise = Promise.all(tasks).then(function () {
      checkPromise = null;
      var baseCur = currentBaseVersion();
      var baseRemoteVersion = '';
      var baseUpdate = false;
      var baseRequired = false;
      var baseRequiredMessage = '';
      if (baseRemote && baseRemote.remote) {
        applyBaseConfig(baseRemote.remote);
        baseRemoteVersion = String(baseRemote.remote.apk_version || baseRemote.remote.version || '');
        if (baseRemoteVersion) {
          var cmp = compareVersions(baseRemoteVersion, baseCur);
          if (cmp > 0) baseUpdate = true;
        }
      }
      if (shellPlan && shellPlan.baseOk === false) {
        baseUpdate = true;
        baseRequired = true;
        baseRequiredMessage = shellPlan.message || '';
        if (!baseRemoteVersion && shellPlan.release && shellPlan.release.minBaseVersion) {
          baseRemoteVersion = String(shellPlan.release.minBaseVersion);
        }
      }
      var contentUpdate = !!(contentPlan && contentPlan.needUpdate && contentPlan.dataVersion);
      var shellUpdate = !!(shellPlan && shellPlan.needUpdate && shellPlan.shellVersion);
      var result = {
        namespace: cfg.namespace,
        baseUpdate: baseUpdate,
        baseRequired: baseRequired,
        baseRequiredMessage: baseRequiredMessage,
        baseVersion: baseRemoteVersion,
        currentBaseVersion: baseCur,
        contentUpdate: contentUpdate,
        contentVersion: contentUpdate ? String(contentPlan.dataVersion) : '',
        shellUpdate: shellUpdate,
        shellVersion: shellUpdate ? String(shellPlan.shellVersion) : '',
        hasUpdate: baseUpdate || contentUpdate || shellUpdate,
        contentPlan: contentPlan,
        shellPlan: shellPlan,
        probeOk: anyOk,
      };
      lastCheckResult = result;
      if (anyOk) writeLSValue(AUTO_CHECK_KEY, Date.now());
      return result;
    }, function (err) {
      checkPromise = null;
      throw err;
    });
    return checkPromise;
  }

  function dialogProvider() {
    try {
      if (cfg.namespace === 'books' && window.BK && typeof window.BK.openDialog === 'function') return 'bk';
      if (window.CX && typeof window.CX.openDialog === 'function') return 'cx';
      if (window.BK && typeof window.BK.openDialog === 'function') return 'bk';
    } catch (e) {}
    return '';
  }

  function comboKey(res) {
    return [res.contentVersion || '', res.shellVersion || '', res.baseVersion || '', res.baseRequired ? '1' : '0'].join('|');
  }

  function showPromptDialog(title, descHtml, buttonsHtml, onClose) {
    var provider = dialogProvider();
    if (!provider) return null;
    var isBk = provider === 'bk';
    var maskId = 'cxHotUpdatePrompt_' + (cfg.namespace || 'app');
    var html = isBk
      ? '<div class="bk-dialog"><div class="bk-dialog-title">' + title + '</div>' +
        '<div class="bk-dialog-body"><div class="bk-dialog-desc" id="cxHotUpdateDesc">' + descHtml + '</div></div>' +
        '<div class="bk-dialog-actions">' + buttonsHtml + '</div></div>'
      : '<div class="cx-dialog"><div class="cx-dialog-title">' + title + '</div>' +
        '<div class="cx-dialog-desc" id="cxHotUpdateDesc">' + descHtml + '</div>' +
        '<div class="cx-dialog-actions">' + buttonsHtml + '</div></div>';
    try {
      if (isBk) {
        return window.BK.openDialog({ id: maskId, html: html, onClose: onClose });
      }
      return window.CX.openDialog({
        id: maskId,
        html: html,
        className: 'cx-dialog-mask',
        onClose: onClose,
        noMaskDismiss: false,
      });
    } catch (e) { return null; }
  }

  function openBaseUpdateDialog() {
    try {
      var isNative = !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' &&
        window.Capacitor.isNativePlatform());
      if (window.AppUpdate) {
        if (isNative) {
          if (typeof window.AppUpdate.showCloudflareUpdateDialog === 'function') {
            window.AppUpdate.showCloudflareUpdateDialog({ forceLegacy: true });
            return;
          }
          if (typeof window.AppUpdate.showGitHubUpdateDialog === 'function') {
            window.AppUpdate.showGitHubUpdateDialog({ forceLegacy: true });
            return;
          }
        } else if (typeof window.AppUpdate.showPwaUpdateDialog === 'function') {
          window.AppUpdate.showPwaUpdateDialog({ root: (window.CX_ROOT || './'), forceLegacy: true });
          return;
        }
      }
    } catch (e) {}
    try { if (window.alert) window.alert('请前往应用商店或发布页更新安装包'); } catch (e) {}
  }

  function applyFromPrompt(res, dlg) {
    var descEl = document.getElementById('cxHotUpdateDesc');
    var laterBtn = document.getElementById('cxHotUpdateLater');
    var nowBtn = document.getElementById('cxHotUpdateNow');
    var done = false;
    if (res.baseUpdate) {
      if (dlg && dlg.close) dlg.close();
      openBaseUpdateDialog();
      return;
    }
    if (laterBtn) laterBtn.style.display = 'none';
    if (nowBtn) nowBtn.disabled = true;
    function setDesc(text) {
      if (descEl) descEl.innerHTML = text;
    }
    var chain = Promise.resolve();
    if (res.contentUpdate && content) {
      chain = chain.then(function () {
        setDesc('正在检查内容更新...');
        return content.check({ auto: false });
      }).then(function (plan) {
        if (!plan || !plan.needUpdate) return null;
        setDesc('正在下载内容...');
        return content.apply(plan, { background: false, concurrency: 3 }).then(function (result) {
          if (result && result.failed) throw new Error('内容更新失败（' + result.failed + ' 个文件）');
          return result;
        });
      }).then(function () {
        try { if (content && typeof content.cleanup === 'function') content.cleanup(); } catch (e) {}
        refreshAssets();
        refreshStorageBytes();
      });
    }
    if (res.shellUpdate && shell) {
      chain = chain.then(function () {
        setDesc('正在下载应用壳...');
        return shell.check({ auto: false, force: true });
      }).then(function (plan) {
        if (!plan || !plan.needUpdate || !plan.shellVersion) return null;
        return shell.install(plan, {}).then(function () {
          return shell.activate({ shellVersion: plan.shellVersion, persist: true });
        });
      });
    }
    chain.then(function () {
      done = true;
      setDesc('更新完成，正在重新加载...');
      if (dlg && dlg.close) dlg.close();
      setTimeout(function () { try { window.location.reload(); } catch (e) {} }, 600);
    }).catch(function (err) {
      var msg = (err && err.message) || String(err);
      if (window.console) console.warn('[HotUpdate] 更新失败', msg);
      setDesc('更新失败：' + msg);
      if (laterBtn) { laterBtn.style.display = ''; laterBtn.textContent = '关闭'; }
      if (nowBtn) { nowBtn.disabled = false; nowBtn.textContent = '重试'; }
      if (nowBtn) nowBtn.onclick = function () {
        if (nowBtn.disabled) return;
        applyFromPrompt(res, dlg);
      };
    });
    if (!done) { /* 保持弹框打开直到完成或失败 */ }
  }

  function presentUpdates(res) {
    if (!res) return;
    var has = !!res.hasUpdate;
    if (!has) {
      var okHtmlBk = '<button class="bk-dialog-confirm bk-dialog-primary" id="cxHotUpdateOk">知道了</button>';
      var okHtmlCx = '<button class="cx-dialog-confirm" id="cxHotUpdateOk">知道了</button>';
      var isBk = dialogProvider() === 'bk';
      var dlgOk = showPromptDialog('检查更新', '当前已是最新版本', isBk ? okHtmlBk : okHtmlCx, null);
      if (dlgOk) {
        var okBtn = document.getElementById('cxHotUpdateOk');
        if (okBtn) okBtn.onclick = function () { if (dlgOk.close) dlgOk.close(); };
      }
      return;
    }
    var lines = [];
    if (res.baseUpdate) {
      if (res.baseVersion) {
        lines.push('<div>安装包：v' + res.baseVersion + '（当前 v' + res.currentBaseVersion + '）</div>');
      } else {
        lines.push('<div>安装包：需要更新（当前 v' + res.currentBaseVersion + '）</div>');
      }
    }
    // 内容数据与应用壳属于同一套热更，合并为一个“热更版本”条目展示
    var hotParts = [];
    if (res.contentUpdate) hotParts.push('内容 ' + res.contentVersion);
    if (res.shellUpdate) hotParts.push('应用壳 ' + res.shellVersion);
    if (hotParts.length) lines.push('<div>热更版本：' + hotParts.join(' · ') + '</div>');
    if (res.baseRequired && res.baseRequiredMessage) {
      lines.push('<div>' + String(res.baseRequiredMessage) + '</div>');
    }
    var isBk2 = dialogProvider() === 'bk';
    var laterHtml = isBk2
      ? '<button class="bk-dialog-cancel" id="cxHotUpdateLater">稍后</button>'
      : '<button class="cx-dialog-cancel" id="cxHotUpdateLater">稍后</button>';
    var nowHtml = isBk2
      ? '<button class="bk-dialog-confirm bk-dialog-primary" id="cxHotUpdateNow">立即更新</button>'
      : '<button class="cx-dialog-confirm" id="cxHotUpdateNow">立即更新</button>';
    var confirmed = false;
    var dlg = showPromptDialog('发现更新', lines.join(''), laterHtml + nowHtml, function () {
      if (!confirmed) writeLSValue(DISMISS_KEY, comboKey(res));
    });
    if (!dlg) return;
    var laterBtn = document.getElementById('cxHotUpdateLater');
    var nowBtn = document.getElementById('cxHotUpdateNow');
    if (laterBtn) laterBtn.onclick = function () {
      writeLSValue(DISMISS_KEY, comboKey(res));
      if (dlg.close) dlg.close();
    };
    if (nowBtn) nowBtn.onclick = function () {
      confirmed = true;
      applyFromPrompt(res, dlg);
    };
  }

  function checkForUpdates(opts) {
    opts = opts || {};
    var manual = !!opts.manual;
    var statusEl = opts.statusEl || null;
    if (hotDisabled() || disabled) {
      if (statusEl) { statusEl.textContent = '热更已禁用'; statusEl.className = 'cache-status'; }
      return Promise.resolve({ skipped: true, reason: 'disabled', hasUpdate: false });
    }
    if (!manual) {
      if (!autoCheckEnabled()) return Promise.resolve({ skipped: true, reason: 'auto-disabled', hasUpdate: false });
      try {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          return Promise.resolve({ skipped: true, reason: 'offline', hasUpdate: false });
        }
      } catch (e) {}
      var last = Number(readLSValue(AUTO_CHECK_KEY)) || 0;
      if (last && Date.now() - last < CHECK_INTERVAL_MS) {
        return Promise.resolve({ skipped: true, reason: 'throttled', hasUpdate: false });
      }
    }
    if (statusEl) { statusEl.textContent = '正在检查更新...'; statusEl.className = 'cache-status'; }
    return probeUpdates().then(function (res) {
      res.manual = manual;
      if (statusEl) {
        if (res.hasUpdate) {
          statusEl.textContent = '发现可用更新';
          statusEl.className = 'cache-status success';
        } else {
          statusEl.textContent = '✓ 已是最新版本';
          statusEl.className = 'cache-status success';
        }
      }
      if (manual) {
        presentUpdates(res);
      } else if (res.hasUpdate) {
        var dismissed = readLSValue(DISMISS_KEY);
        if (dismissed !== comboKey(res)) presentUpdates(res);
      }
      return res;
    }).catch(function (err) {
      if (statusEl) {
        statusEl.textContent = '检查更新失败: ' + ((err && err.message) || '网络不可用');
        statusEl.className = 'cache-status error';
      }
      return { skipped: false, error: (err && err.message) || String(err), hasUpdate: false };
    });
  }

  function scheduleAutoCheck() {
    if (autoTimer) {
      try { clearTimeout(autoTimer); } catch (e) {}
      autoTimer = null;
    }
    if (hotDisabled() || disabled) return;
    if (!autoCheckEnabled()) return;
    autoTimer = setTimeout(function () {
      autoTimer = null;
      checkForUpdates({ auto: true });
    }, 1500);
  }

  function applyAutoCheckSetting() {
    scheduleAutoCheck();
  }

  // 兼容旧调用：只检查并提示，不再静默安装/激活。
  function refreshContent() {
    return checkForUpdates({ manual: true });
  }
  function checkShell() {
    return Promise.resolve(lastCheckResult && lastCheckResult.shellPlan || null);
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
      scheduleAutoCheck();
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
      checkForUpdates: checkForUpdates,
      applyAutoCheckSetting: applyAutoCheckSetting,
      autoCheckEnabled: autoCheckEnabled,
      getLastCheckResult: function () { return lastCheckResult; },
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
