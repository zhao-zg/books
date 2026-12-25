    // ── 远程配置拉取（检查更新时维护 sponsor_enabled 等运行时开关）────────
    // 从 CF 服务器拉取 config.json，缓存 sponsor_enabled 到 localStorage，
    // 覆盖 window.BK_SERVERS.sponsor_enabled，动态控制顾念微工按钮可见性。
    AppUpdate.fetchRemoteConfig = function() {
        var servers = (window.BK_SERVERS && window.BK_SERVERS.cloudflare) || [];
        if (!servers.length) return Promise.resolve();
        var ts = Date.now();
        // 依次尝试多个 CF 服务器，任一成功即止
        var tryFetch = function(idx) {
            if (idx >= servers.length) return Promise.resolve(null);
            var url = servers[idx].replace(/\/+$/, '') + '/config.json?t=' + ts;
            return fetch(url, { cache: 'no-cache' })
                .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
                .then(function(data) {
                    // 运行时配置：开关 / 使用时长门槛 / 图片 / 链接 / 定时窗口
                    AppUpdate.applySponsorConfig(data);
                    return data;
                })
                .catch(function() { return tryFetch(idx + 1); });
        };
        // 检查间隔节流：同一会话内不重复请求（5 分钟）
        var lastFetch = 0;
        try { lastFetch = parseInt(localStorage.getItem('bk_remote_config_ts') || '0', 10); } catch(e) {}
        if (Date.now() - lastFetch < 5 * 60 * 1000) return Promise.resolve(null);
        return tryFetch(0).then(function(data) {
            if (data) { try { localStorage.setItem('bk_remote_config_ts', String(Date.now())); } catch(e) {} }
        }).catch(function() {});
    };

    // 应用远程赞助配置（config.json / version.json 均可）：覆盖到 BK_SERVERS 并缓存
    // 字段映射与定时判断实现见 sponsor-core.js，三端同一份
    AppUpdate.applySponsorConfig = function(data) {
        if (!data || typeof data !== 'object') return;
        window.BK_SERVERS = window.BK_SERVERS || {};
        if (window.CXUsage && window.CXUsage.applyUsageStatsConfig) {
            window.CXUsage.applyUsageStatsConfig(window.BK_SERVERS, data);
        }
        if (!window.CXSponsor || !window.CXSponsor.applySponsorConfig) return;
        var patch = window.CXSponsor.applySponsorConfig(window.BK_SERVERS, data);
        if (!patch) return;
        try { localStorage.setItem('bk_remote_sponsor_cfg', JSON.stringify(patch)); } catch(e) {}
        try {
            var off = window.BK_SERVERS.sponsorEnabled === false || window.BK_SERVERS.sponsor_enabled === false;
            localStorage.setItem('bk_remote_sponsor_enabled', off ? '0' : '1');
        } catch(e) {}
        if (window.BK && window.BK.evaluateSponsor) window.BK.evaluateSponsor();
    };

    // 兼容旧调用：仅覆盖开关
    AppUpdate.applySponsorOverride = function(enabled) {
        AppUpdate.applySponsorConfig({ sponsor_enabled: !!enabled });
    };

    // 启动时立即应用本地缓存的远程赞助配置（避免远程配置未返回时按钮闪烁/时间窗错乱）
    AppUpdate.applyCachedSponsor = function() {
        try {
            var raw = localStorage.getItem('bk_remote_sponsor_cfg');
            if (raw) {
                var patch = JSON.parse(raw);
                window.BK_SERVERS = window.BK_SERVERS || {};
                for (var k in patch) window.BK_SERVERS[k] = patch[k];
                if (window.BK && window.BK.evaluateSponsor) window.BK.evaluateSponsor();
                return;
            }
            var cached = localStorage.getItem('bk_remote_sponsor_enabled');
            if (cached === '0' || cached === '1') {
                AppUpdate.applySponsorOverride(cached === '1');
            }
        } catch(e) {}
    };

    // ── 静默后台检查更新 ────────────────────────────────────────────
    AppUpdate.silentCheckUpdate = async function() {
        // 热更容器：自动检查由 CXHotUpdate.checkForUpdates 统一管理，不再重复请求
        if (window.CXHotUpdate) return;
        if (window.__BK_LOCAL_DEV__) return;
        if (this._configReady) { await this._configReady; this._configReady = null; }
        try { if (sessionStorage.getItem('bk_update_toast_shown')) return; } catch(e) {}

        var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
        var isStandalone = (window.navigator.standalone === true) ||
                           (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

        // ★ 拉取远程配置，维护 sponsor_enabled（无论是否检查更新都拉取）
        AppUpdate.fetchRemoteConfig();

        if (isCapacitor) {
            // ★ 使用全局 version 竞速：一次竞速，结果缓存 5 分钟复用
            var Race = window.BK && window.BK.RaceFastest;
            if (!Race) return;
            getCurrentApkVersion().then(function(currentVersion) {
                Race.version().then(function(result) {
                    if (!result) return;
                    // version.json 同样可覆盖顾念微工配置（与 cx 一致：检查更新即下发）
                    AppUpdate.applySponsorConfig(result.data);
                    var latest = result.data.apk_version || result.data.version || '';
                    if (!latest) return;
                    var cmp = AppUpdate.compareVersion(latest.replace('v', ''), currentVersion.replace('v', ''));
                    if (cmp > 0) showUpdateToast(latest, 'capacitor');
                }).catch(function() {
                    // ★ 竞速失败：清理缓存，下次重新竞速
                    if (window.BK && window.BK.RaceFastest) {
                        window.BK.RaceFastest.invalidateVersion();
                    }
                });
            }).catch(function() {});
        } else if (isStandalone) {
            var root = window.BK_ROOT || './';
            var currentPwa = '';
            try { currentPwa = localStorage.getItem('bk_pwa_version') || ''; } catch(e) {}
            fetch(root + 'version.json?t=' + Date.now(), { cache: 'no-cache' })
                .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
                .then(function(v) {
                    AppUpdate.applySponsorConfig(v);
                    var latest = v.version || v.apk_version || '';
                    if (!latest) return;
                    var cmp = currentPwa
                        ? AppUpdate.compareVersion(latest, currentPwa)
                        : (latest ? 1 : 0);
                    if (cmp > 0) showUpdateToast(latest, 'pwa');
                }).catch(function() {
                    // ★ 请求失败：清理竞速缓存，下次重新竞速
                    if (window.BK && window.BK.RaceFastest) {
                        window.BK.RaceFastest.invalidateVersion();
                    }
                });
        }
    };

    function showUpdateToast(version, type) {
        try { if (sessionStorage.getItem('bk_update_toast_shown')) return; } catch(e) {}
        try { sessionStorage.setItem('bk_update_toast_shown', '1'); } catch(e) {}

        if (document.getElementById('bkUpdateToast')) return;

        var toast = document.createElement('div');
        toast.id = 'bkUpdateToast';
        toast.className = 'bk-update-toast';
        toast.innerHTML =
            '<span class="bk-update-toast-text">🆕 发现新版本 v' + version + '</span>' +
            '<button class="bk-update-toast-action" id="bkUpdateToastAction">查看详情</button>' +
            '<button class="bk-update-toast-close" id="bkUpdateToastClose" aria-label="关闭">×</button>';
        document.body.appendChild(toast);

        function dismiss() {
            toast.style.transition = 'opacity .3s, transform .3s';
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(-100%)';
            setTimeout(function() { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 350);
        }

        document.getElementById('bkUpdateToastClose').addEventListener('click', dismiss);
        document.getElementById('bkUpdateToastAction').addEventListener('click', function() {
            dismiss();
            if (type === 'capacitor') {
                if (window.AppUpdate && window.AppUpdate.showCloudflareUpdateDialog) {
                    window.AppUpdate.showCloudflareUpdateDialog();
                }
            } else {
                var root = window.BK_ROOT || './';
                if (window.AppUpdate && window.AppUpdate.showPwaUpdateDialog) {
                    window.AppUpdate.showPwaUpdateDialog({ root: root });
                }
            }
        });

        setTimeout(dismiss, 5000);
    }

    // 初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() { AppUpdate.init(); });
    } else {
        AppUpdate.init();
    }

    (function() {
        // ★ 启动时立即应用本地缓存的 sponsor_enabled（避免远程配置未返回时按钮闪烁）
        AppUpdate.applyCachedSponsor();

        // v3 统一热更：自动检查与更新提示由 CXHotUpdate 接管
        if (window.CXHotUpdate) return;

        var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
        if (isCapacitor) return;
        var isStandalone = (window.navigator.standalone === true) ||
                           (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
        if (!isStandalone) return;
        try {
            if (localStorage.getItem('bk_auto_check_update') === '1') {
                setTimeout(function() { AppUpdate.silentCheckUpdate(); }, 2000);
            }
        } catch(e) {}
        if (window.__bkPwaUpdateReady) {
            window.__bkPwaUpdateReady = false;
            try { sessionStorage.removeItem('bk_update_toast_shown'); } catch(e) {}
            setTimeout(function() {
                AppUpdate.silentCheckUpdate();
            }, 300);
        }
    })();

    window.AppUpdate = AppUpdate;
