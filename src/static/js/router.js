/*!
 * router.js — SPA hash 路由
 * Hash 格式：
 *   #/                    → 首页（书籍列表）
 *   #/{book-id}           → 加载书籍后转入上次阅读的章节
 *   #/{book-id}/{chapter} → 阅读视图
 *   #/my                  → 我的（个人中心，手机）
 *   #/me                  → 我的（个人中心，平板）
 *   #/bookmarks           → 书签列表
 *
 * 暴露：window.BKRouter
 *   .start()
 *   .navigate(hashPath)        e.g. navigate('my-book') or navigate('my-book/3')
 *   .navigateReplace(hashPath) 同 navigate，但用 replaceState（不新增历史条目）
 *   .back()
 */
(function (win) {
  'use strict';

  var _started = false;
  var _routeIndex = 0;

  /**
   * 保存最后路由到 localStorage
   * 应用重启时可用于恢复上次退出时的页面
   * ★ 同时同步更新 bk_last_page / bk_last_page_time，确保导航后立即生效，
   *   不依赖 visibilitychange / beforeunload 才保存（修复：返回书架后退出，
   *   若退出时 visibilitychange 未触发，bk_last_page 仍为阅读页 URL，
   *   重启时页面记忆优先恢复到阅读页而非书架）
   */
  function _saveLastRoute(path) {
    try {
      localStorage.setItem('bk_last_route', path || '');
      localStorage.setItem('bk_last_page', win.location.href);
      localStorage.setItem('bk_last_page_time', Date.now().toString());
    } catch(e) {}
  }

  /**
   * 获取保存的最后路由
   * 仅在启动时 hash 为空（未指定深链）时使用
   */
  function _getLastRoute() {
    try { return localStorage.getItem('bk_last_route') || ''; } catch(e) { return ''; }
  }

  function getPath() {
    var h = win.location.hash || '#/';
    var raw = h.replace(/^#\/?/, '');
    // ★ decode 解码 URL 编码的中文 bookId（如 bundle-内置书库::阅读的艺术）
    try { return decodeURIComponent(raw); } catch (e) { return raw; }
  }

  // 同时供原生返回、浏览器历史和渲染器判断。单段书名是阅读中转，不能退回它。
  function routeKind(path) {
    var parts = (path || '').split('/').filter(Boolean);
    if (!parts.length) return 'home';
    if (parts.length === 1) {
      if (parts[0] === 'city') return 'city';
      return ['shelf', 'me', 'my', 'bookmarks'].indexOf(parts[0]) !== -1 ? 'home' : 'reading';
    }
    if (parts[0] === 'series' && parts.length <= 3) return 'series';
    return parts.length === 2 ? 'reading' : 'unknown';
  }

  // 路由和弹层的历史条目分开标识。只改片段，保留站点的路径和查询参数。
  function writeRoute(path, push, cityView) {
    var index = _routeIndex + (push || (win.history.state && win.history.state.bkBack) ? 1 : 0);
    var method = push ? 'pushState' : 'replaceState';
    var state = { bkRoute: index };
    if (cityView) state.bkCity = cityView;
    win.history[method](state, '', '#/' + path);
    _routeIndex = index;
  }

  function dispatch(path) {
    var parts = path.split('/').filter(Boolean);
    var prevPath = win.__bkCurrentPath || '';
    var R = win.BKRenderer;
    // ★ 路由切换钩子：必须在更新 __bkCurrentPath 和 scrollTo(0,0) 之前调用，
    //   使书城等来源页能在页面被滚动/覆盖前记录原路径与滚动位置。
    if (R && typeof R.onRouteChange === 'function') {
      try { R.onRouteChange(prevPath, path); } catch (e) { console.warn('[Router] onRouteChange 失败', e); }
    }
    win.__bkCurrentPath = path;
    // ★ 保存最后路由到 localStorage，应用重启后可恢复
    _saveLastRoute(path);
    // 路由切换时关闭搜索面板，已复用的历史条目不会被再次消费。
    if (win.BKSearch && win.BKSearch.close) {
      try { win.BKSearch.close(); } catch (e) {}
    }
    // 通知页面变化（MarkPanel 等组件可监听此事件刷新状态）
    try { document.dispatchEvent(new CustomEvent('reader-page-change', { detail: { path: path } })); } catch (e) {}
    console.log('[Router] dispatch path="' + path + '" parts=' + JSON.stringify(parts) + ' BKRenderer=' + (R ? 'ok' : 'NULL'));
    if (!R) { console.warn('[Router] BKRenderer 未就绪，dispatch 中止'); return; }
    win.scrollTo(0, 0);
    if (parts.length === 1 && (parts[0] === 'me' || parts[0] === 'my')) {
      // me=平板(双栏) / my=手机(单栏)，都是 renderMyPage
      R.renderMyPage();
    } else if (routeKind(path) === 'home') {
      R.renderShelfPage();
    } else if (path === 'city' || (routeKind(path) === 'series' && win.history.state.bkCity)) {
      R.renderCityPage(win.history.state.bkCity);
    } else if (parts.length === 1) {
      R.renderChapterList(parts[0]);
    } else if (parts.length === 2 && parts[0] === 'series') {
      // 决策：#/series/<id> 为系列书籍列表（书城三级下钻的独立深链）。
      // 必须早于通用 2 段路由（否则会被当成 书籍/<章节> 阅读视图 → loadBook 失败）。
      R.renderSeriesPage(parts[1]);
    } else if (parts.length === 3 && parts[0] === 'series') {
      // #/series/<id>/<prefix>：系列内某分类的书籍列表（搜索分类入口深链）
      R.renderSeriesPage(parts[1], parts[2]);
    } else if (parts.length === 2) {
      R.renderReadingView(parts[0], parseInt(parts[1], 10));
    } else {
      R.renderHome();
    }
  }

  function onHashChange() {
    // popstate 已按来源完成返回时不再分发。地址栏直接改 hash 仍是正常导航。
    var path = getPath();
    if (path === win.__bkCurrentPath) return;
    if (!win.history.state || typeof win.history.state.bkRoute !== 'number') _routeIndex++;
    Router.navigateReplace(path);
  }

  function onHistoryChange() {
    // 此时 hash 已是落点，但 __bkCurrentPath 仍是离开前的页面。前进不应被当成返回。
    var state = win.history.state;
    if (!state || typeof state.bkRoute !== 'number') return;
    var back = state.bkRoute < _routeIndex;
    _routeIndex = state.bkRoute;
    var path = getPath();
    // 阅读只有书架和书城两种返回来源。保留真实落点和前进历史，不再二次 back 或补 push。
    if (back && routeKind(win.__bkCurrentPath) === 'reading' && path !== 'shelf' &&
        path !== 'city' && routeKind(path) !== 'series') {
      Router.navigateReplace('shelf');
      return;
    }
    dispatch(path);
  }

  function navigate(hashPath, replace) {
    var path = hashPath || 'shelf';
    var reading = routeKind(win.__bkCurrentPath) === 'reading' && routeKind(path) === 'reading';
    var stack = win.BK && win.BK.backStack;
    if (stack && stack.deferNavigation(reading, function () { navigate(path, replace); })) return;
    // 主动导航同步更新 URL 和视图，不产生 popstate。阅读中切章/换书始终只有一个条目。
    var overlay = win.history.state && win.history.state.bkBack;
    writeRoute(path, !replace && !reading && !overlay && path !== getPath());
    dispatch(path);
  }

  function startAt(path) {
    var state = win.history.state;
    var stack = win.BK && win.BK.backStack;
    // 弹层中刷新：旧回调已随文档销毁，先退到原路由，不能把弹层当作新的阅读深链。
    if (state && state.bkBack && stack && !stack.size() && win.history.length > 1 &&
        stack.deferNavigation(true, function () { startAt(path); })) return;
    if (state && typeof state.bkRoute === 'number') {
      _routeIndex = state.bkRoute;
      dispatch(path);
      return;
    }
    var kind = routeKind(path);
    if (kind === 'reading' || kind === 'series' || kind === 'city') {
      // 冷启动/深链没有站内来源，先提供稳定的返回落点。
      writeRoute('shelf', false);
      if (kind === 'series') writeRoute('city', true);
      writeRoute(path, true);
    } else {
      writeRoute(path, false);
    }
    dispatch(path);
  }

  var Router = {
    start: function () {
      if (_started) return;
      _started = true;
      if (win.BKNavStack) win.BKNavStack.initHomePage();
      if (win.BK && win.BK.backStack) win.BK.backStack.setFallback(onHistoryChange);
      win.addEventListener('hashchange', onHashChange);
      console.log('[Router] start() initialHash="' + win.location.hash + '"');

      // ★ 启动路由恢复：若 URL hash 为空（未指定深链），恢复上次退出时的页面
      var initialPath = getPath();
      if (!initialPath) {
        var saved = _getLastRoute();
        if (saved) {
          // ★ 降级：最后路由是"我的"时，恢复到书架而非"我的"
          var savedRoute = saved.split('/')[0];
          if (savedRoute === 'my' || savedRoute === 'me') {
            console.log('[Router] 最后路由是"我的"，降级恢复至书架');
            saved = 'shelf';
          }
          console.log('[Router] 恢复上次路由: "' + saved + '"');
          initialPath = saved;
        }
      }
      startAt(initialPath || 'shelf');
    },

    // 只在用户下钻时写历史。同一个 #/city 下前进、后退均由 popstate 恢复。
    pushCityView: function (view) {
      writeRoute(win.__bkCurrentPath, true, view);
    },

    navigate: function (hashPath) {
      navigate(hashPath, false);
    },

    back: function () {
      win.history.back();
    },

    navigateReplace: function (hashPath) {
      navigate(hashPath, true);
    },

    routeKind: routeKind,

    currentPath: function () {
      return getPath();
    },

    /** 保存当前路由到 localStorage（供 AppLifecycle 切后台时调用） */
    saveCurrentRoute: function () {
      _saveLastRoute(win.__bkCurrentPath || getPath());
    }
  };

  win.BKRouter = Router;

}(window));
