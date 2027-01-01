(function (win) {
    'use strict';

    var nativeApp = null;
    var handling = false;

    // 加载中、加载失败、单章书和 PDF 都是阅读页，不依赖 loadBook 成功后才有的标志。
    function backFromPage(allowExit) {
        var router = win.BKRouter;
        var renderer = win.BKRenderer;
        if (!router || !renderer) return;
        var path = win.__bkCurrentPath;
        var kind = router.routeKind(path);
        var current = router.currentPath();
        var state = win.history.state;
        var reading = kind === 'reading' || router.routeKind(current) === 'reading' ||
            document.body.classList.contains('bk-reading-page');
        // 只消费路由器明确创建的站内条目，不能根据 WebView.canGoBack 猜测或退到站外。
        if (state && state.bkRoute > 0 && path === current && win.history.length > 1 &&
                (kind === 'reading' || kind === 'series' || state.bkCity)) {
            win.history.back();
            return;
        }
        if (reading) {
            if (win.BKNavStack.hideNow) win.BKNavStack.hideNow();
            if (renderer.goBackFromReading) renderer.goBackFromReading('shelf');
            else router.navigateReplace('shelf');
        } else if (kind === 'series') {
            router.navigateReplace('city');
        } else if (kind === 'city' && renderer.goBackInHome && renderer.goBackInHome()) {
            return;
        } else if (kind === 'unknown' || !path || path !== current) {
            router.navigateReplace('shelf');
        } else if (allowExit && nativeApp) {
            // 只有原生系统键、路由和 URL 一致、确认在顶层，才允许退出。
            nativeApp.exitApp();
        }
    }

    function requestBack(allowExit) {
        if (handling) return;
        handling = true;
        try {
            var stack = win.BK && win.BK.backStack;
            if (stack && stack.dismissTop()) return;
            backFromPage(allowExit);
        } finally {
            win.setTimeout(function () { handling = false; }, 50);
        }
    }

    function initHomePage() {
        var cap = win.Capacitor;
        var app = cap && cap.Plugins && cap.Plugins.App;
        if (nativeApp || !app || !app.addListener || (cap.isNativePlatform && !cap.isNativePlatform())) return;
        nativeApp = app;
        app.addListener('backButton', function () { requestBack(true); });
    }

    // 在弹层自己的 keydown 之前处理，避免同一次 Esc 先收弹层、又被阅读快捷键退书。
    win.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
        var overlay = win.BK && win.BK.backStack && win.BK.backStack.size();
        if (!overlay) {
            if (!win.BKRouter || win.BKRouter.routeKind(win.__bkCurrentPath) !== 'reading') return;
            if (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) requestBack(false);
    }, true);

    win.BKNavStack = {
        initHomePage: initHomePage,
        back: function () { requestBack(false); }
    };
})(window);
