/*
 * 最小启动壳引导逻辑（不可热更，随整包发布）
 * 流程：读本地指针 → 启动守卫计数/回退 → 离线安装内置种子 → 切入应用壳
 * 容器：Capacitor WebView（M0，setServerBasePath）或 PWA 引导 SW（/app/ → /app/run/）
 */
(function () {
  'use strict';

  var LS_PENDING = 'cu_shell_pending';
  var $title = document.getElementById('boot-title');
  var $detail = document.getElementById('boot-detail');
  var $spinner = document.getElementById('boot-spinner');
  var $actions = document.getElementById('boot-actions');
  var $retry = document.getElementById('boot-retry');

  function setStatus(title, detail) {
    if ($title) $title.textContent = title || '';
    if ($detail) $detail.textContent = detail || '';
    if ($spinner) $spinner.hidden = false;
    if ($actions) $actions.hidden = true;
  }

  function showError(title, detail) {
    if ($title) $title.textContent = title || '启动失败';
    if ($detail) $detail.textContent = detail || '';
    if ($spinner) $spinner.hidden = true;
    if ($actions) $actions.hidden = false;
  }

  function writePending(p) {
    try { localStorage.setItem(LS_PENDING, JSON.stringify(p)); } catch (e) {}
  }

  function registerSW() {
    if (!('serviceWorker' in navigator)) return Promise.resolve();
    return navigator.serviceWorker.register('./sw.js', { scope: './' }).then(function () {
      return new Promise(function (resolve) {
        var done = false;
        function finish() { if (!done) { done = true; resolve(); } }
        setTimeout(finish, 2500);
        navigator.serviceWorker.ready.then(finish, finish);
        if (!navigator.serviceWorker.controller) {
          navigator.serviceWorker.addEventListener('controllerchange', finish);
        } else {
          finish();
        }
      });
    }).catch(function () {});
  }

  function bootNative(SU, meta, cur, usable, baseChanged, keepPending) {
    var nativePersist = !!(SU.hasNativeShell && SU.hasNativeShell());
    if (usable) {
      return SU.installContentSeed({ force: baseChanged }).catch(function () {}).then(function () {
        setStatus('正在进入应用…', '');
        return SU.activate({ shellVersion: cur.shellVersion, persist: nativePersist, noPending: keepPending || nativePersist });
      });
    }
    // 首装 / 整包升级 / 当前壳损坏：离线安装内置种子
    return SU.installSeed({ force: true }).then(function () {
      return SU.installContentSeed({ force: true }).catch(function () {});
    }).then(function () {
      setStatus('正在进入应用…', '');
      return SU.activate({ shellVersion: meta.seedShellVersion, persist: nativePersist, noPending: nativePersist });
    }).catch(function (seedErr) {
      // 种子缺失/校验失败 → 联网更新兜底
      setStatus('正在下载最新版本…', '内置资源不可用，尝试联网获取');
      var plan = null;
      return SU.check({}).then(function (p) {
        plan = p;
        if (!plan || !plan.baseOk) throw new Error((plan && plan.reason) || '需要更新应用基础包');
        if (!plan.shellVersion) throw new Error('发布源未提供应用壳');
        if (plan.needUpdate) return SU.install(plan, {});
        return null;
      }).then(function () {
        return SU.activate({ shellVersion: plan.shellVersion, persist: nativePersist, noPending: nativePersist });
      }).catch(function (netErr) {
        throw new Error('内置启动资源不可用（' + ((seedErr && seedErr.message) || '校验失败') +
          '），联网更新也失败（' + ((netErr && netErr.message) || '网络不可用') + '）');
      });
    });
  }

  function bootWeb(SU, meta, cur, usable, keepPending) {
    return registerSW().then(function () {
      if (usable) {
        setStatus('正在进入应用…', '');
        return SU.activate({ shellVersion: cur.shellVersion, noPending: keepPending, persist: false });
      }
      setStatus('正在获取应用…', '首次打开需要联网下载应用壳');
      var plan = null;
      return SU.check({}).then(function (p) {
        plan = p;
        if (!plan || !plan.baseOk) throw new Error((plan && plan.reason) || '需要更新应用基础包');
        if (!plan.shellVersion) throw new Error('发布源未提供应用壳');
        if (plan.needUpdate) return SU.install(plan, {});
        return null;
      }).then(function () {
        return SU.activate({ shellVersion: plan.shellVersion, persist: false });
      });
    }).then(function () {
      setStatus('正在进入应用…', '');
      location.replace('./run/');
    });
  }

  function main() {
    if ($retry) $retry.addEventListener('click', function () { location.reload(); });
    var SU = window.ShellUpdater;
    if (!SU) {
      showError('启动组件缺失', 'shell-updater.js 未加载，请更新或重新安装应用');
      return;
    }
    var meta = null, state = null, cur = null, pending = null, keepPending = false;
    var nativePlugin = !!(SU.hasNativeShell && SU.hasNativeShell());
    var nativeState = null;
    var stopped = false;
    setStatus('正在启动…', '正在读取本地启动配置');
    SU.loadMeta().then(function (m) {
      meta = m;
      return SU.getState();
    }).then(function (st) {
      state = st;
      pending = st.pending;
      cur = st.current;
      if (nativePlugin) {
        // 原生插件接管启动守卫（ShellPlugin.prepareBoot）：JS 侧不再重复计数/回退
        return Promise.resolve(SU.nativeState ? SU.nativeState() : null).then(function (ns) {
          nativeState = ns;
          if (ns && ns.currentPath) {
            cur = {
              shellVersion: ns.currentVersion || '',
              dir: ns.currentPath,
              baseVersion: (cur && cur.baseVersion) || (meta && meta.baseVersion) || '',
            };
          } else if (ns && ns.guard && ns.guard.shellDir) {
            // 未持久化 serverBasePath（persist:false 激活）时，从守卫记录恢复当前壳
            var guardDir = ns.guard.shellDir;
            var guardVer = ns.guard.shellVersion || '';
            cur = {
              shellVersion: guardVer,
              dir: guardDir,
              baseVersion: (cur && cur.baseVersion) || (meta && meta.baseVersion) || '',
            };
          } else {
            cur = null;
          }
          pending = null;
          var guard = ns && ns.guard;
          if (guard && guard.lastFailure && !(ns && ns.currentPath) &&
              guard.lastFailure === (meta && meta.seedShellVersion)) {
            // 内置种子壳也连续启动失败：停在错误页，避免死循环重装损坏的种子
            stopped = true;
            showError('启动失败', '应用壳连续启动失败，已回退到启动页。请重新安装应用或检查更新。');
          }
          return null;
        });
      }
      // 启动守卫：上次切入的壳未 markBootOk，计数达到阈值（2 次尝试）→ 回退
      if (pending && pending.shellVersion && (pending.attempts || 0) >= 2) {
        return SU.rollback({ noReload: true, persist: false }).then(function () {
          pending = null;
          return SU.getState();
        }).then(function (st2) { state = st2; cur = st2.current; });
      }
      if (pending && pending.shellVersion) {
        pending.attempts = (pending.attempts || 0) + 1;
        writePending(pending);
      }
      return null;
    }).then(function () {
      if (stopped) return null;
      var baseChanged = !!(cur && cur.baseVersion && meta.baseVersion && cur.baseVersion !== meta.baseVersion);
      if (SU.isNative() && baseChanged) {
        // 整包升级：旧 base 的壳不再使用，重新安装新版本内置种子
        keepPending = false;
        return bootNative(SU, meta, cur, false, true, false);
      }
      keepPending = !nativePlugin && !!(pending && cur && pending.shellVersion === cur.shellVersion);
      return (cur && cur.shellVersion ? SU.shellReady(cur.shellVersion) : Promise.resolve(false))
        .then(function (ok) {
          return SU.isNative()
            ? bootNative(SU, meta, cur, !!ok, false, keepPending)
            : bootWeb(SU, meta, cur, !!ok, keepPending);
        });
    }).catch(function (err) {
      showError('启动失败', (err && err.message) || String(err));
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
