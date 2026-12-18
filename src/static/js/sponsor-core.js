/* ═══════════════════════════════════════════════════════════════════════════
 * 顾念微工（赞助）通用逻辑 —— cx / bible / books 三端共用同一份源码
 * ---------------------------------------------------------------------------
 * 本文件在三个仓库中逐字节一致，项目差异只通过 createSponsor(adapter) 的参数传入：
 *   入口元素 id、关闭按钮 id、CSS 类名、存储键、配置对象来源、点击回调。
 *
 * 提供的能力：
 *   1. 累计前台使用时长跟踪（页面可见才计时，切后台/锁屏暂停，持久化到 localStorage）
 *   2. 开放时间窗判定（规则与 sponsor-schedule.js、functions/_middleware.js 完全一致）
 *   3. 入口显隐统一评估（关闭 / 时间窗外 / 时长不足 → 隐藏；幂等，可重复调用）
 *   4. 回到前台与每分钟复查（时间窗到期自动隐藏入口并关闭已打开的弹框）
 *   5. 底部快捷链接渲染 + 多链接竞速跳转（HEAD 探测，全部失败回退点击项）
 * ═══════════════════════════════════════════════════════════════════════════ */
(function (root) {
    'use strict';

    var SPONSOR = root.CXSponsor = root.CXSponsor || {};

    function toInt(value, fallback) {
        var n = parseInt(value, 10);
        return isFinite(n) ? n : fallback;
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    /* 累计前台使用时长：只在页面可见时计时，避免后台/锁屏时间被计入。
     * 三端存储键不同（cx_active_ms / bible_active_ms / bk_active_ms），由 adapter 传入。 */
    function createActiveTimeTracker(key) {
        var start = null; // 当前前台会话起始时间戳（内存），null 表示处于后台

        function loadTotal() {
            try { return toInt(localStorage.getItem(key), 0); } catch (e) { return 0; }
        }
        function saveTotal(ms) {
            try { localStorage.setItem(key, String(ms)); } catch (e) {}
        }
        function onVisible() {
            if (start === null) start = Date.now();
        }
        function onHidden() {
            if (start === null) return;
            var added = Date.now() - start;
            start = null;
            saveTotal(loadTotal() + added);
        }

        // 累计前台时长（含当前仍在进行的会话）
        function getActiveMs() {
            var total = loadTotal();
            if (start !== null) total += (Date.now() - start);
            return total;
        }

        if (typeof document !== 'undefined') {
            if (document.visibilityState !== 'hidden') onVisible();
            document.addEventListener('visibilitychange', function () {
                if (document.hidden) onHidden();
                else onVisible();
            });
            // 切后台/卸载兜底保存
            window.addEventListener('pagehide', onHidden);
            window.addEventListener('beforeunload', onHidden);
        }

        return { getActiveMs: getActiveMs, onVisible: onVisible, onHidden: onHidden };
    }

    /* 多链接竞速：并发 HEAD 探测，首个可达者获胜；窗口内没有 raceFastest 时用本地实现 */
    function probeFastest(urls, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var settled = false;
            var failures = 0;
            var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                reject(new Error('timeout'));
            }, timeoutMs);

            urls.forEach(function (url) {
                fetch(url, { method: 'HEAD', cache: 'no-cache' })
                    .then(function (resp) {
                        if (settled) return;
                        if (!resp.ok) throw new Error('http ' + resp.status);
                        settled = true;
                        clearTimeout(timer);
                        resolve(url);
                    })
                    .catch(function () {
                        if (settled) return;
                        failures += 1;
                        if (failures >= urls.length) {
                            settled = true;
                            clearTimeout(timer);
                            reject(new Error('all unreachable'));
                        }
                    });
            });
        });
    }

    // 赞助总开关：兼容 snake_case（config.json / remote-config.js）与 camelCase（version.json）
    function enabledOf(c) {
        if (!c) return null;
        if (typeof c.sponsorEnabled === 'boolean') return c.sponsorEnabled;
        if (typeof c.sponsor_enabled === 'boolean') return c.sponsor_enabled;
        return null;
    }

    // 累计使用时长门槛（分钟）：兼容两种命名
    function minutesOf(c) {
        if (!c) return 0;
        var v = c.sponsorShowMinutes !== undefined ? c.sponsorShowMinutes : c.sponsor_show_minutes;
        return toInt(v, 0);
    }

    // 把远程配置（config.json / version.json 的 sponsor_*）覆盖到 *_SERVERS
    // 返回实际写入的补丁（camelCase 键）；没有可应用字段时返回 null
    function applySponsorConfig(servers, data) {
        if (!servers || !data || typeof data !== 'object') return null;
        var patch = {};
        var enabled = enabledOf(data);
        if (enabled !== null) patch.sponsorEnabled = enabled;
        var minutes = data.sponsor_show_minutes !== undefined ? data.sponsor_show_minutes : data.sponsorShowMinutes;
        if (typeof minutes === 'number' && isFinite(minutes)) patch.sponsorShowMinutes = minutes;
        var images = data.sponsor_images || data.sponsorImages;
        if (images && typeof images === 'object') patch.sponsorImages = images;
        var links = Array.isArray(data.sponsor_links) ? data.sponsor_links
                  : (Array.isArray(data.sponsorLinks) ? data.sponsorLinks : null);
        if (links) patch.sponsorLinks = links;
        var sched = data.sponsor_schedule || data.sponsorSchedule;
        if (sched && typeof sched === 'object') patch.sponsorSchedule = sched;
        if (!Object.keys(patch).length) return null;
        for (var k in patch) servers[k] = patch[k];
        if (patch.sponsorSchedule) {
            console.log('[赞助] 服务器配置覆盖: sponsorSchedule enabled=' + patch.sponsorSchedule.enabled);
        }
        if (typeof patch.sponsorEnabled === 'boolean') {
            console.log('[赞助] 服务器配置覆盖: sponsorEnabled=' + patch.sponsorEnabled);
        }
        return patch;
    }

    /**
     * 创建某一端的赞助控制器。
     * adapter = {
     *   servers:      function() -> 配置对象（CX_SERVERS / BK_SERVERS），默认 window.CX_SERVERS
     *   entryId:      入口元素 id
     *   entryDisplay: 显示时的 style.display 值（'inline-flex' / 'flex' / ''）
     *   closeId:      弹框关闭按钮 id（时间窗外自动关闭用）
     *   onOpen:       点击入口时的回调（打开赞助弹框）
     *   activeKey:    累计时长存储键
     *   linkClass / linksClass: 快捷链接条目 / 容器的 CSS 类名
     * }
     */
    function createSponsor(adapter) {
        adapter = adapter || {};
        var cfgOf = adapter.servers || function () { return root.CX_SERVERS || {}; };
        var entryDisplay = adapter.entryDisplay == null ? 'inline-flex' : adapter.entryDisplay;
        var linkClass = adapter.linkClass || 'cx-sponsor-link';
        var linksClass = adapter.linksClass || 'cx-sponsor-links';
        var tracker = createActiveTimeTracker(adapter.activeKey || 'sponsor_active_ms');
        var runtimeStarted = false;

        function cfg() { return cfgOf() || {}; }

        // 定时开放配置：version.json（检查更新下发）优先，remote-config.js（构建时写入）兜底
        function schedule() {
            var c = cfg();
            if (typeof root.CX.sponsorScheduleOf === 'function') return root.CX.sponsorScheduleOf(c);
            return c.sponsorSchedule || c.sponsor_schedule || null;
        }

        // 是否处于开放时间窗；规则脚本未加载时不额外限制
        function isOpen(nowMs) {
            if (typeof root.CX.sponsorWindowOpen !== 'function') return true;
            return root.CX.sponsorWindowOpen(schedule(), nowMs);
        }

        // 入口显示条件：赞助未关闭 + 处于时间窗 + 累计前台时长达到 sponsorShowMinutes（0/未配置 = 立即显示）
        function entryVisible() {
            if (enabledOf(cfg()) === false) return false;
            if (!isOpen()) return false;
            var minutes = minutesOf(cfg());
            if (!(minutes > 0)) return true;
            return tracker.getActiveMs() >= minutes * 60000;
        }

        // 统一评估入口显隐（幂等）：面板/菜单重建后再次调用即可；窗口反复开关不重复绑定点击
        function evaluate() {
            var el = document.getElementById(adapter.entryId || '');
            if (!el) return;
            if (!entryVisible()) {
                // 时间段外 / 已关闭 / 时长未到：隐藏入口并重置显示标记（已累计时长保留）
                el.style.display = 'none';
                el.dataset.probed = '';
                return;
            }
            if (adapter.onOpen && !el.dataset.clickBound) {
                el.dataset.clickBound = '1';
                el.addEventListener('click', function () {
                    // 二次防护：点击瞬间时间窗已关闭则不弹框
                    if (!isOpen()) return;
                    adapter.onOpen();
                });
            }
            if (el.dataset.probed) return;
            el.dataset.probed = '1';
            el.style.display = entryDisplay;
        }

        // 启动：立即评估一次 + 回到前台评估 + 每分钟复查（时间窗到期自动隐藏/关闭，全局只注册一次）
        function start() {
            evaluate();
            if (runtimeStarted) return;
            runtimeStarted = true;
            document.addEventListener('visibilitychange', function () {
                if (!document.hidden) evaluate();
            });
            setInterval(function () {
                if (!isOpen()) {
                    var closeBtn = document.getElementById(adapter.closeId || '');
                    if (closeBtn) closeBtn.click();
                }
                evaluate();
            }, 60000);
        }

        // 快捷链接分组：文字相同的多个地址视为同一入口的多个镜像，只展示一条
        function linkGroups() {
            var list = cfg().sponsorLinks || cfg().sponsor_links || [];
            var groups = [];
            var indexByText = {};
            for (var i = 0; i < list.length; i++) {
                var item = list[i] || {};
                if (!item.url) continue;
                var text = item.text || item.label || '外部链接';
                var key = '$' + text;
                if (Object.prototype.hasOwnProperty.call(indexByText, key)) {
                    groups[indexByText[key]].urls.push(item.url);
                } else {
                    indexByText[key] = groups.length;
                    groups.push({ text: text, urls: [item.url] });
                }
            }
            return groups;
        }

        function pickRandom(list) {
            return list[Math.floor(Math.random() * list.length)];
        }

        // 展示用链接列表：同文字多镜像合并为一条，每个入口随机选一条地址展示
        function links() {
            var groups = linkGroups();
            var out = [];
            for (var i = 0; i < groups.length; i++) {
                out.push({ text: groups[i].text, url: pickRandom(groups[i].urls) });
            }
            return out;
        }

        // 渲染底部快捷链接；点击由调用方 preventDefault 后交给 openLink(idx)
        function linksHtml() {
            var list = links();
            if (!list.length) return '';
            var rows = '';
            for (var i = 0; i < list.length; i++) {
                rows += '<a class="' + linkClass + '" href="' + escapeHtml(list[i].url) +
                    '" data-idx="' + i + '" target="_blank" rel="noopener noreferrer">' +
                    (typeof window.CX_ICON === 'function' ? window.CX_ICON('link') : '🔗') + ' ' +
                    escapeHtml(list[i].text) + '</a>';
            }
            return '<div class="' + linksClass + '">' + rows + '</div>';
        }

        // 竞速跳转：同文字多镜像 / 多入口并发 HEAD 探测，首个可达者获胜；
        // 全部不可达时在该入口的镜像里随机回退一条
        function openLink(idx) {
            var groups = linkGroups();
            if (!(idx >= 0 && idx < groups.length)) return;
            var group = groups[idx];
            var urls = [];
            for (var i = 0; i < groups.length; i++) {
                for (var j = 0; j < groups[i].urls.length; j++) {
                    if (urls.indexOf(groups[i].urls[j]) === -1) urls.push(groups[i].urls[j]);
                }
            }
            var target = pickRandom(group.urls);
            if (urls.length === 1) {
                window.open(target, '_blank');
                return;
            }
            // 打乱候选顺序：多个镜像同时可达时也保持随机
            for (var k = urls.length - 1; k > 0; k--) {
                var r = Math.floor(Math.random() * (k + 1));
                var tmp = urls[k]; urls[k] = urls[r]; urls[r] = tmp;
            }
            var racer;
            if (typeof root.CX.raceFastest === 'function') {
                racer = root.CX.raceFastest(urls, {
                    fetchOptions: { method: 'HEAD', cache: 'no-cache' },
                    timeout: 5000,
                    logPrefix: '[赞助链接]',
                    validate: function (r) { return r.ok; }
                });
            } else {
                racer = probeFastest(urls, 5000);
            }
            racer.then(function (result) {
                window.open(typeof result === 'string' ? result : (result && result.url) || target, '_blank');
            }).catch(function () {
                window.open(target, '_blank');
            });
        }

        return {
            tracker: tracker,
            cfg: cfg,
            schedule: schedule,
            isOpen: isOpen,
            entryVisible: entryVisible,
            evaluate: evaluate,
            start: start,
            links: links,
            linksHtml: linksHtml,
            openLink: openLink
        };
    }

    SPONSOR.applySponsorConfig = applySponsorConfig;
    SPONSOR.createActiveTimeTracker = createActiveTimeTracker;
    SPONSOR.createSponsor = createSponsor;
    SPONSOR.escapeHtml = escapeHtml;
    SPONSOR.probeFastest = probeFastest;
})(typeof window !== 'undefined' ? window : this);
