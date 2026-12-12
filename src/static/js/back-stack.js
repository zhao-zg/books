/**
 * back-stack.js — 全局回退栈 + 对话框 + 滚动锁定
 *
 * 提供三个核心模块：
 *   window.BK.backStack        — 回退回调栈（导航回退时依次弹出）
 *   window.BK.openDialog(opts) — 通用对话框（遮罩 + 内容）
 *   window.BK.lockOverlayScroll(el, closeFn) — 锁定遮罩滚动
 *
 * 挂载：window.BK（确保 window.BK = window.BK || {}）
 */
(function (win) {
    'use strict';

    win.BK = win.BK || {};

    // ═══════════════════════════════════════════════════════════════════════
    //  1. 回退栈  BK.backStack
    // ═══════════════════════════════════════════════════════════════════════

    // 回退栈：每项 { fn, token }。token 唯一标识 push 时为该弹层新增的历史条目
    // （写入 history.state.bkBackId），用于在主动关闭时校验「当前历史条目是否仍
    // 是自己的那一条」——只有校验通过才允许 history.back()。
    // token = 0 表示「尚未认领」（该弹层在某个 back() 飞行期间打开，见 push）。
    var _stack = [];
    var _fallback = null;
    var _skipCount = 0;
    var _seq = 0;
    var _backInFlight = 0; // pop()/discard() 已发出、popstate 尚未落地的 history.back() 数量

    /**
     * 当前 history 条目是否仍是本模块为该 token push 出来的那一条。
     *
     * 为什么必须校验：history.back() 是异步的（popstate 稍后才到）。若在
     * discard()/pop() 之后同一轮事件循环里又有别人 pushState（典型：弹层先关
     * 再开、或弹层被整页重渲染移除后重新打开），那条排队中的 back() 会把当前
     * 位置从「新条目」退回「上一条条目」，栈与历史随即错位；此后用户再关闭
     * 任意弹层时，back() 就会退到「上一个路由」——书架长按菜单关闭后误跳书城
     * 就是这条链路（上一个路由恰好是 #/city）。
     *
     * 校验失败说明历史位置已被改写（别的导航 / replaceState / 排队中的 back），
     * 此时绝不能盲目 back()，只丢弃回调即可，否则会跳走整页。
     */
    function _ownsCurrentEntry(token) {
        if (!token) return false; // 未认领：不动历史（由 _claimLandedEntry 收尾）
        try {
            var st = win.history.state;
            return !!(st && st.bkBack === true && st.bkBackId === token);
        } catch (e) {
            return false;
        }
    }

    /**
     * 认领「back() 落地的那条历史条目」。
     *
     * 场景：弹层 A 关闭（discard → back() 排队）后，同一轮事件循环里弹层 B 打开
     * （pushState）。back() 落地时并不会回到基础路由条目，而是退回 A 的条目，
     * B 新压入的那条被抛弃——于是 B 在关闭时无法 back()（条目已不是自己的），
     * 历史里残留一条无主条目。这里在落地瞬间把这条件目转认领给 B，使后续
     * discard() 的步进依然精确（既不多退一步跳到上一个路由，也不残留条目）。
     *
     * 只在落点本身是「弹层条目」（history.state.bkBack）时认领：若落点是普通
     * 路由条目（用户主动后退等），绝不能改写它，否则关闭弹层会退走整页。
     */
    function _claimLandedEntry() {
        if (_backInFlight > 0) return; // 还有 back() 在飞行中，等最后一次落地再认领
        var st;
        try { st = win.history.state; } catch (e) { return; }
        if (!st || st.bkBack !== true) return;
        for (var i = _stack.length - 1; i >= 0; i--) {
            var entry = _stack[i];
            if (!entry || entry.token) continue;
            var token = ++_seq;
            entry.token = token;
            try { history.replaceState({ bkBack: true, bkBackId: token }, ''); } catch (e) {}
            return;
        }
    }

    // 正向导航抑制：router.js 的 navigate 设置 __bkForwardNavPending，
    // popstate 到达时 fallback 函数（nav-back.js）内部检查并消费此标记，
    // 若为 true 说明是正向导航的副作用，跳过回退逻辑。
    // （__bkForwardNavTs + 5s 安全网自动清除标记，见 router.js）

    // popstate 监听器：浏览器返回键/手势触发时，执行栈顶回调
    window.addEventListener('popstate', function () {
        if (_skipCount > 0) {
            _skipCount--;
            if (_backInFlight > 0) _backInFlight--;
            _claimLandedEntry();
            return;
        }
        if (_stack.length > 0) {
            var top = _stack.pop();
            var fn = top && top.fn;
            if (typeof fn === 'function') {
                try { fn(); } catch (e) {
                    console.error('[BackStack] popstate callback error:', e);
                }
            }
        } else if (_fallback) {
            // ★ 退出流程中，跳过 fallback（退出时 history.back() 触发的 popstate 不应再触发返回逻辑）
            if (window.__bkExiting) {
                console.log('[BackStack] popstate suppressed (exiting)');
                return;
            }
            // ★ 正向导航抑制统一由 fallback 函数内部处理（nav-back.js），
            //    back-stack.js 不再消费 __bkForwardNavPending 标记。
            //    这样 popstate 仅负责执行回退栈回调或调用 fallback，
            //    而 __bkForwardNavPending 的检查与消费集中在 fallback 一处，避免双重消费。
            try { _fallback(); } catch (e) {
                console.error('[BackStack] fallback error:', e);
            }
        }
    });

    var BKBackStack = {
        /**
         * 压入一个回退回调
         * @param {Function} fn - 回退时执行的函数
         */
        push: function (fn) {
            if (typeof fn === 'function') {
                // 有 back() 正在飞行：本次 pushState 压入的条目会被那条 back() 立刻抛弃，
                // 先不认领（token=0），等 popstate 落地后由 _claimLandedEntry 认领落点条目。
                var token = _backInFlight > 0 ? 0 : ++_seq;
                _stack.push({ fn: fn, token: token });
                try {
                    history.pushState(token ? { bkBack: true, bkBackId: token } : { bkBack: true }, '');
                } catch (e) {}
            }
        },

        /**
         * 弹出栈顶回调并消耗对应 history 条目（回调由 popstate 监听器执行）
         *
         * 只有「当前历史条目仍是本条 push 出来的那一条」时才 history.back()；
         * 否则只丢弃回调（此时历史位置已被其它导航改写，再 back 会跳走整页）。
         */
        pop: function () {
            if (_stack.length === 0) return;
            var entry = _stack.pop();
            if (!_ownsCurrentEntry(entry.token)) return;
            _skipCount++;
            _backInFlight++;
            try { history.back(); } catch (e) {}
        },

        /**
         * 弹出栈顶回调但不执行（用于手动关闭后同步栈）
         *
         * 同样先校验历史位置，避免「排队中的 back + 新的 pushState」错位后
         * 多退一步历史（书架长按菜单关闭后误跳书城的根因链路）。
         */
        discard: function () {
            if (_stack.length === 0) return;
            var entry = _stack.pop();
            if (!_ownsCurrentEntry(entry.token)) return;
            _skipCount++;
            _backInFlight++;
            try { history.back(); } catch (e) {}
        },

        /**
         * 仅弹出栈顶回调，不触发 history.back（用于“点击章节跳转”场景：
         * 此时抽屉的 pushState 历史条目会被后续 router 的 replaceState 复用，
         * 不应再 history.back 与跳转抢历史记录，否则会跳回原章节）
         */
        silentPop: function () {
            if (_stack.length > 0) {
                _stack.pop();
            }
        },

        /**
         * 返回栈大小
         * @returns {number}
         */
        size: function () {
            return _stack.length;
        },

        /**
         * 标记跳过下一次 pop（用于 history.back 触发时的防重入）
         */
        skipNext: function () {
            _skipCount++;
            setTimeout(function () { if (_skipCount > 0) _skipCount--; }, 200);
        },

        /**
         * 设置栈为空时的兜底处理函数
         * @param {Function} fn
         */
        setFallback: function (fn) {
            _fallback = fn;
        }
    };

    win.BK.backStack = BKBackStack;

    // ═══════════════════════════════════════════════════════════════════════
    //  2. 通用对话框  BK.openDialog
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * 打开一个对话框
     * @param {Object} opts - { id: string, html: string, className: string, onClose: Function }
     * @returns {{ mask: HTMLElement, close: Function } | null}
     *   如果 id 对应的对话框已存在，返回 null
     */
    function openDialog(opts) {
        opts = opts || {};
        var id = opts.id || '';
        var html = opts.html || '';

        // 防重复：如果同 id 的遮罩已存在，返回 null
        if (id && document.getElementById(id)) {
            return null;
        }

        // 创建遮罩
        var mask = document.createElement('div');
        mask.className = opts.className || 'bk-dialog-mask';
        if (id) mask.id = id;
        mask.innerHTML = html;
        document.body.appendChild(mask);

        // 强制重排后显示动画
        void mask.offsetWidth;
        mask.classList.add('show');

        var _closed = false;
        var _discarded = false;

        function _destroy() {
            if (_closed) return;
            _closed = true;
            if (_cleanupScroll) _cleanupScroll();
            mask.classList.remove('show');
            setTimeout(function () {
                if (mask.parentNode) mask.parentNode.removeChild(mask);
            }, 220);
            if (opts.onClose) opts.onClose();
        }

        // 注册到 backStack（系统返回键关闭弹框）
        BKBackStack.push(function() { _destroy(); });

        // 主动关闭：销毁 DOM + 消耗 history 记录
        function close() {
            _destroy();
            if (!_discarded) {
                _discarded = true;
                BKBackStack.discard();
            }
        }

        // lockOverlayScroll 统一处理防滚动穿透
        var _cleanupScroll = lockOverlayScroll(mask, function() { close(); });

        // 移动端：拦截触摸事件，防止穿透到底层内容（滑动、点击等）
        // 只在遮罩背景区域（e.target === mask）拦截，弹框内容区域的触摸仍正常冒泡
        // touchstart 上 preventDefault 会阻止 click 合成，因此需要在此主动关闭弹框
        mask.addEventListener('touchstart', function (e) {
            if (e.target === mask) {
                e.preventDefault();
                e.stopPropagation();
                close();
            }
        }, { passive: false });
        mask.addEventListener('touchmove', function (e) {
            if (e.target === mask) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, { passive: false });

        // 桌面/鼠标端：click 处理
        mask.addEventListener('click', function (e) {
            if (e.target === mask) {
                e.stopPropagation();
                close();
            }
        });

        return { mask: mask, close: close };
    }

    win.BK.openDialog = openDialog;

    // ═══════════════════════════════════════════════════════════════════════
    //  3. 滚动锁定  BK.lockOverlayScroll
    // ═══════════════════════════════════════════════════════════════════════

    var _scrollLockCount = 0;
    var _lockTimestamp = 0;
    // 安全超时：锁定超过 30 秒后，页面重新可见时自动释放
    var _SCROLL_LOCK_MAX_MS = 30000;

    function _lockBodyScroll() {
        _scrollLockCount++;
        if (_scrollLockCount === 1) {
            _lockTimestamp = Date.now();
            document.documentElement.classList.add('bk-scroll-locked');
            document.body.classList.add('bk-scroll-locked');
            // 确保样式存在
            if (!document.getElementById('bk-scroll-lock-style')) {
                var s = document.createElement('style');
                s.id = 'bk-scroll-lock-style';
                s.textContent = '.bk-scroll-locked{overflow:hidden!important;touch-action:none!important}';
                document.head.appendChild(s);
            }
        }
    }

    function _unlockBodyScroll() {
        _scrollLockCount = Math.max(0, _scrollLockCount - 1);
        if (_scrollLockCount === 0) {
            _lockTimestamp = 0;
            document.documentElement.classList.remove('bk-scroll-locked');
            document.body.classList.remove('bk-scroll-locked');
        }
    }

    // 暴露内部函数，供 theme-toggle.js 等统一使用同一计数器
    win.BK._lockBodyScroll = _lockBodyScroll;
    win.BK._unlockBodyScroll = _unlockBodyScroll;

    // 安全机制：页面重新可见时，若锁定已超时则强制释放
    function _safetyUnlock() {
        if (_scrollLockCount > 0 && _lockTimestamp &&
            (Date.now() - _lockTimestamp) > _SCROLL_LOCK_MAX_MS) {
            _scrollLockCount = 0;
            _lockTimestamp = 0;
            document.documentElement.classList.remove('bk-scroll-locked');
            document.body.classList.remove('bk-scroll-locked');
        }
    }

    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') {
            _safetyUnlock();
        }
    });

    // 自愈机制：用户尝试触摸滚动时，若无可见遮罩则自动释放锁定
    document.addEventListener('touchstart', function () {
        if (_scrollLockCount > 0) {
            // 检查是否还有可见的 bk-dialog-mask 或 bk-modal-mask
            var masks = document.querySelectorAll('.bk-dialog-mask.show, .bk-modal-mask.show, .hl-modal-mask, .scripture-popup-overlay, .bk-toc-overlay.open, .bk-lightbox-overlay.bk-lightbox-active, .bk-image-viewer-overlay.show, .bk-shelf-quick-mask.is-open, .bk-install-mask, .bk-search-overlay, .bk-mp-overlay.bk-mp-visible');
            var hasVisibleMask = false;
            for (var i = 0; i < masks.length; i++) {
                if (masks[i].offsetParent !== null) {
                    hasVisibleMask = true;
                    break;
                }
            }
            if (!hasVisibleMask) {
                // 无可见遮罩但仍锁定 → 强制释放
                _scrollLockCount = 0;
                _lockTimestamp = 0;
                document.documentElement.classList.remove('bk-scroll-locked');
                document.body.classList.remove('bk-scroll-locked');
            }
        }
    }, { passive: true });

    /**
     * 锁定遮罩/对话框的滚动，并在触摸遮罩背景时调用 closeFn
     * @param {HTMLElement} overlayEl - 遮罩元素
     * @param {Function} [closeFn] - 触摸遮罩背景时的回调
     * @returns {Function} cleanup - 调用以解除锁定
     */
    function lockOverlayScroll(overlayEl, closeFn) {
        _lockBodyScroll();

        var touchStartY = 0;

        function onTouchStart(e) {
            touchStartY = e.touches ? e.touches[0].clientY : 0;
            // 遮罩背景区域的触摸事件阻止穿透到底层内容
            if (e.target === overlayEl) {
                e.preventDefault();
                e.stopPropagation();
                // preventDefault 会阻止 click 合成，需要在此主动调用关闭回调
                if (closeFn) closeFn();
            }
        }

        function onTouchMove(e) {
            // 如果触摸目标就是遮罩本身（非子元素），阻止滚动 + 阻止冒泡
            if (e.target === overlayEl) {
                e.preventDefault();
                e.stopPropagation();
            }
        }

        function onWheel(e) {
            if (e.target === overlayEl) {
                e.preventDefault();
            }
        }

        if (overlayEl) {
            overlayEl.addEventListener('touchstart', onTouchStart, { passive: false });
            overlayEl.addEventListener('touchmove', onTouchMove, { passive: false });
            overlayEl.addEventListener('wheel', onWheel, { passive: false });
        }

        var cleaned = false;

        function cleanup() {
            if (cleaned) return;
            cleaned = true;
            if (_observer) { _observer.disconnect(); _observer = null; }
            if (overlayEl) {
                overlayEl.removeEventListener('touchstart', onTouchStart);
                overlayEl.removeEventListener('touchmove', onTouchMove);
                overlayEl.removeEventListener('wheel', onWheel);
            }
            _unlockBodyScroll();
        }

        // MutationObserver：自动检测遮罩从 DOM 中被移除（防止 cleanup 未调用导致永久锁定）
        var _observer = null;
        if (overlayEl && overlayEl.parentNode) {
            _observer = new MutationObserver(function (mutations) {
                for (var i = 0; i < mutations.length; i++) {
                    var removed = mutations[i].removedNodes;
                    for (var j = 0; j < removed.length; j++) {
                        if (removed[j] === overlayEl || removed[j].contains(overlayEl)) {
                            cleanup();
                            return;
                        }
                    }
                }
                // 遮罩本身还在但已脱离文档树（如被 replaceChild）
                if (!document.body.contains(overlayEl)) {
                    cleanup();
                }
            });
            _observer.observe(overlayEl.parentNode, { childList: true, subtree: true });
        }

        return cleanup;
    }

    win.BK.lockOverlayScroll = lockOverlayScroll;

}(window));
