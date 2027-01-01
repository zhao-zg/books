/**
 * sync-webdav-trigger.js — WebDAV 同步触发器
 *
 * 监听 router 的 reader-page-change 事件，在退书时 debounce 2s 后台触发双向同步。
 * 不阻塞退出操作，同步失败仅 console.warn。
 *
 * 触发逻辑：
 *   - 进入阅读视图（#/bookId/chapter）：取消尚未执行的退书同步
 *   - 退出阅读视图（从阅读视图切到非阅读视图）：debounce 2s → BK.SyncWebDAV.sync()
 *   - 正在同步时，手动请求共用 Promise；新退书请求合并成一轮后续同步
 *   - 仅在配置私人同步目标时触发，失败后联网或回到前台时按需重试
 *
 * 同步状态事件（任务 5，供任务 6 中心页订阅）：
 *   - onSyncStateChange(cb)   订阅状态变化，返回取消订阅函数
 *   - getSyncState()          读当前状态快照
 *   - 状态形状：{ running, lastSyncTs, lastResult, lastError }
 *   - 开始时广播 { running: true }；结束/失败时广播终态（running: false + 结果）
 *   - 未配置 WebDAV 时不广播（无状态转移）
 *
 * 依赖：BK.SyncWebDAV（sync-webdav.js）、WebDavManager（webdav-manager.js）、BKRouter（router.js）
 * 挂载：window.BK.SyncWebDAVTrigger
 */
(function (win) {
    'use strict';

    var DEBOUNCE_MS = 2000;
    var _debounceTimer = null;
    var _inFlight = null;
    var _queuedTarget = null;
    var _target = null;
    var _lastWasReading = false; // 上一次 dispatch 时是否处于阅读视图

    // ── 同步状态（任务 5：供中心页订阅）──────────────────────────
    function emptyState() {
        return { running: false, lastSyncTs: null, lastResult: null, lastError: null };
    }
    var _syncState = emptyState();
    var _stateSubs = []; // 状态订阅者列表

    /** 广播状态到所有订阅者（浅拷贝，防外部改内部状态） */
    function _broadcastState() {
        var snapshot = getSyncState();
        _stateSubs.slice().forEach(function (cb) {
            try {
                cb(snapshot);
            } catch (e) {
                // 单个订阅者异常不影响其余订阅者
                console.warn('[SyncWebDAVTrigger] 状态订阅者异常:', e);
            }
        });
    }

    /**
     * 订阅同步状态变化
     * @param {Function} cb(state)  状态回调
     * @returns {Function} 取消订阅函数
     */
    function onSyncStateChange(cb) {
        if (typeof cb !== 'function') return function () {};
        _stateSubs.push(cb);
        return function () {
            var idx = _stateSubs.indexOf(cb);
            if (idx >= 0) _stateSubs.splice(idx, 1);
        };
    }

    /** 读当前同步状态快照 */
    function getSyncState() {
        if (_target && _target !== targetOf(getConfig())) return emptyState();
        return {
            running: _syncState.running,
            lastSyncTs: _syncState.lastSyncTs,
            lastResult: _syncState.lastResult,
            lastError: _syncState.lastError
        };
    }

    /** 错误条目汇总（result.errors → 单条可读信息） */
    function _summarizeErrors(errors) {
        if (!Array.isArray(errors) || !errors.length) return null;
        var parts = [];
        for (var i = 0; i < errors.length && i < 5; i++) {
            var e = errors[i];
            parts.push((e && (e.id || '') ? e.id + ': ' : '') + (e && e.error ? e.error : '未知错误'));
        }
        var suffix = errors.length > 5 ? '（等 ' + errors.length + ' 项）' : '';
        return '同步完成但有错误：' + parts.join('；') + suffix;
    }

    /**
     * 判断 path 是否为阅读视图（2 段：bookId/chapter）
     */
    function isReadingPath(path) {
        if (!path || typeof path !== 'string') return false;
        var parts = path.split('/').filter(Boolean);
        // 排除 series/<id>（2 段）和 series/<id>/<prefix>（3 段）
        if (parts.length === 2 && parts[0] === 'series') return false;
        return parts.length === 2;
    }

    /**
     * 获取 WebDAV 配置（仅当已配置且启用时返回）
     */
    function getConfig() {
        try {
            var manager = win.WebDavManager;
            if (!manager || typeof manager.getSyncConfig !== 'function') return null;
            // 显式选择为空代表未配置，绝不能回落到正在浏览的书库。
            var cfg = manager.getSyncConfig();
            return cfg && !cfg.preset ? cfg : null;
        } catch (e) {
            return null;
        }
    }

    function targetOf(cfg) {
        return cfg && JSON.stringify([cfg.id, cfg.url, cfg.startPath, cfg.username]);
    }

    async function syncOnce(expectedTarget) {
        try {
            var manager = win.WebDavManager;
            if (manager && manager.ensureCryptoReady) await manager.ensureCryptoReady();
            var config = getConfig();
            if (!config || (expectedTarget && (expectedTarget !== targetOf(config) || _lastWasReading))) return;
            if (_target !== targetOf(config)) _syncState = emptyState();
            _target = targetOf(config);
            _syncState.running = true;
            _syncState.lastError = null;
            _broadcastState();
            if (!win.BK || !win.BK.SyncWebDAV) throw new Error('WebDAV 同步组件未加载');
            var result = await win.BK.SyncWebDAV.sync(config, {
                isCurrent: function () { return _target === targetOf(getConfig()); }
            });
            _syncState.lastError = _summarizeErrors(result && result.errors);
            _syncState.lastResult = _syncState.lastError ? null : result;
        } catch (err) {
            _syncState.lastResult = null;
            _syncState.lastError = (err && err.message) ? err.message : String(err);
        }
        _syncState.running = false;
        _syncState.lastSyncTs = Date.now();
        if (_syncState.lastError) console.warn('[SyncWebDAVTrigger] 同步失败:', _syncState.lastError);
        _broadcastState();
    }

    function startSync(retryTarget) {
        if (_inFlight) {
            var selected = targetOf(getConfig());
            if (_target && _target !== selected) _queuedTarget = selected;
            return _inFlight;
        }
        cancelDebounce();
        _inFlight = Promise.resolve().then(async function () {
            try {
                await syncOnce(retryTarget);
                while (_queuedTarget) {
                    var target = _queuedTarget;
                    _queuedTarget = null;
                    await syncOnce(target);
                }
            } finally {
                _inFlight = null;
            }
        });
        return _inFlight;
    }

    function runSync() {
        return startSync(null);
    }

    function onExit() {
        cancelDebounce();
        if (_inFlight) _queuedTarget = targetOf(getConfig());
        else runSync();
    }

    function retryFailed() {
        if (!_lastWasReading && !_inFlight && _target && _syncState.lastError) startSync(_target);
    }

    function onVisibilityChange() {
        // WebView / 浏览器切入后台会冻结计时器，尽早执行已经排队的退书同步。
        if (document.hidden) {
            if (_debounceTimer) onExit();
        } else {
            retryFailed();
        }
    }

    /**
     * 取消 debounce 定时器
     */
    function cancelDebounce() {
        if (_debounceTimer) {
            clearTimeout(_debounceTimer);
            _debounceTimer = null;
        }
    }

    /**
     * 事件处理：reader-page-change
     */
    function onPageChange(e) {
        var path = '';
        try {
            path = e && e.detail && typeof e.detail.path === 'string' ? e.detail.path :
                (win.BKRouter ? win.BKRouter.currentPath() : win.__bkCurrentPath || '');
        } catch (err) {
            return;
        }

        var isReading = isReadingPath(path);

        if (isReading) {
            // 迅速重新进书时，防抖期与等待上次同步的队列都应取消，避免打断阅读。
            cancelDebounce();
            _queuedTarget = null;
            _lastWasReading = true;
        } else {
            // 从阅读视图退出 → debounce 2s 后同步
            if (_lastWasReading) {
                cancelDebounce();
                _debounceTimer = setTimeout(onExit, DEBOUNCE_MS);
            }
            _lastWasReading = false;
        }
    }

    /**
     * 初始化：绑定事件监听
     */
    function init() {
        if (win.__syncWebDavTriggerInit) return;
        win.__syncWebDavTriggerInit = true;
        _lastWasReading = isReadingPath(win.__bkCurrentPath);
        document.addEventListener('reader-page-change', onPageChange);
        document.addEventListener('visibilitychange', onVisibilityChange);
        win.addEventListener('online', retryFailed);
        console.log('[SyncWebDAVTrigger] 已初始化，监听 reader-page-change');
    }

    // 导出
    win.BK = win.BK || {};
    win.BK.SyncWebDAVTrigger = {
        init: init,
        runSync: runSync,
        isReadingPath: isReadingPath,
        // 同步状态事件（任务 6 中心页订阅）
        onSyncStateChange: onSyncStateChange,
        getSyncState: getSyncState,
        _onPageChange: onPageChange // 暴露用于测试
    };

    // 自动初始化（DOMContentLoaded 或已 ready）
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})(window);
