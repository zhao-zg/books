/**
 * lan-sync-panel.js — 局域网同步 UI 面板
 *
 * 全屏弹层，含：
 *   - 本机状态（设备名、服务状态、IP 地址、扫码连接）
 *   - 可用设备列表（NSD 发现 + 手动输入 IP）
 *   - 传输内容选择（仅数据 / 含书完整包）
 *   - 传输日志
 *
 * 依赖：
 *   - LanSyncWebRTC / LanSyncWebRTCUI；Books 另有可选的 LanSync HTTP 服务
 *
 * 挂载：window.BK.LanSyncPanel 或 window.CX.sync.LanSyncPanel
 *
 * show()/hide() 已接入 BK.backStack，支持系统返回键返回上一层（对齐 data-sync-page 模式）
 */
(function (win) {
    'use strict';

    var dataOnly = !!(win.CX && win.CX.syncConfig);
    var host = dataOnly ? (win.CX.sync = win.CX.sync || {}) : (win.BK = win.BK || {});
    var panelSession = 0; // 隐藏后忽略上一轮的异步启动、连接与回调
    var wrtcSession = 0;
    var modeDialog = null;

    var state = {
        serverRunning: false,
        serverInfo: null,    // {port, ipAddress}
        devices: [],          // [{name, ip, port}]
        logs: [],             // [{time, msg}]
        mode: 'data',         // 'data' | 'full'
        transferring: false,
        // PWA↔PWA WebRTC 状态
        wrtc: {
            supported: false,
            connected: false,
            isInitiator: false,
            offerText: null,    // 本机生成的 offer 信令文本
            answerText: null,   // 对端生成的 answer 信令文本
            scanning: false
        },
        // NSD 自动发现状态机（P0-1/P1-1/P1-2/P2）
        scan: {
            scanning: false,          // 当前是否处于扫描中（UI 反馈）
            lastResultAt: 0,         // 最近一次发现到设备的时间戳
            consecutiveEmptyRounds: 0 // 连续无结果轮数（达到阈值触发降级提示）
        }
    };

    // 扫描状态机参数
    var SCAN_RETRY_MS = 5000;        // P0-1：发现启动后 5s 无任何发现回调 → 重试
    var SCAN_FAST_RETRY_MAX = 3;     // P0-1：快速重试上限（防连续 discover 打爆系统）
    var SCAN_PERIOD_MS = 5000;       // P1-2：面板打开期间周期重扫间隔（保险丝：NSD 本身持续监听，设备上线即时回调；周期重扫仅防底层发现静默失效）
    var SCAN_EMPTY_DEGRADE_THRESHOLD = 2; // P2：连续空轮阈值 → 降级提示
    var _scanTimer = null;           // 重试/周期重扫定时器
    var _scanFastRetries = 0;        // 当前连续快速重试次数
    var _degradeNotified = false;    // 本轮降级提示是否已弹（避免每隔 5s 重复 toast）
    var _discoveryFailNotified = false; // 自动发现启动失败提示是否已弹

    var panelEl = null;
    var logArea = null;
    var _inBackStack = false; // 是否已注册到 backStack（系统返回键关闭面板）

    // ── 面板渲染 ──────────────────────────────────────────────────

    function _ensurePanel() {
        panelEl = document.getElementById('lan-sync-panel');
        if (!panelEl) {
            panelEl = document.createElement('div');
            panelEl.id = 'lan-sync-panel';
            panelEl.className = 'lan-sync-overlay';
            panelEl.style.display = 'none';
            document.body.appendChild(panelEl);
        }
        _renderPanel();
    }

    function _renderPanel() {
        if (!panelEl) return;
        // NSD 在输入期间也会重扫；重建内容时保留手动地址和未提交的信令。
        var previous = panelEl.querySelectorAll('.lan-sync-input-ip, .lan-sync-wrtc-input');
        var active = document.activeElement;
        var info = state.serverInfo || {};
        var running = state.serverRunning;
        var nativeSync = _isNative();
        var isHttpsPage = false;
        try { isHttpsPage = win.location && win.location.protocol === 'https:'; } catch (e) {}
        var tipText = dataOnly
            ? '两台设备连接同一局域网，打开同一应用的局域网同步。先交换连接码，再交换应答码；也可复制信令文本给对方粘贴。请勿公开分享。'
            : nativeSync
            ? '两台设备连接同一个 WiFi 后，即可互相传输书籍与阅读进度。'
            : (isHttpsPage
                ? '当前为 HTTPS 网页版：请用下方「扫码直连」在两台设备间直接互传（浏览器会拦截到局域网 HTTP 地址的连接）。'
                : '当前为浏览器版：请让另一台设备（APK）开启「本机同步」后手动输入其地址连接，或使用下方「扫码直连」在两台设备间直接互传。');

        var devicesHtml = state.devices.map(function (d) {
            return '<div class="lan-sync-device" data-ip="' + _esc(d.ip) + '" data-port="' + d.port + '">' +
                '<span class="lan-sync-device-icon">📱</span>' +
                '<span class="lan-sync-device-name">' + _esc(d.name) + '</span>' +
                '<span class="lan-sync-device-addr">' + _esc(d.ip) + ':' + d.port + '</span>' +
                '<button class="lan-sync-btn-push" data-ip="' + _esc(d.ip) + '" data-port="' + d.port + '">发送</button>' +
                '</div>';
        }).join('');

        // P1-1/P1-2：扫描状态 UI 反馈（扫描中 / 发现设备后停止扫描反馈）
        var scanHintHtml = '';
        if (state.scan.scanning) {
            scanHintHtml = '<div class="lan-sync-scan-hint">正在扫描附近的设备…</div>';
        }

        if (!devicesHtml) {
            devicesHtml = scanHintHtml +
                '<div class="lan-sync-no-device">还没有发现其他设备</div>' +
                '<div class="lan-sync-no-device-hint">请确认两台设备已连接同一个 WiFi，并已在对方设备上打开「局域网同步」</div>';
        } else {
            devicesHtml = devicesHtml + scanHintHtml;
        }

        // PWA↔PWA 区域
        var wrtcHtml = _renderWrtcSection();

        // HTTPS 网页版无法直连局域网 HTTP（混合内容拦截）：直接隐藏无效的输入/扫码控件，避免死路操作
        var httpDirectUsable = nativeSync || !isHttpsPage;
        var directConnectHtml = httpDirectUsable
            ? '      <div class="lan-sync-section-title">找到设备后，点「发送」</div>' +
              '      <div class="lan-sync-no-device-hint">IP 直连使用明文 HTTP，仅限可信局域网。也可使用下方扫码直连。</div>' +
              '      <div class="lan-sync-manual">' +
              '        <input type="text" class="lan-sync-input-ip" placeholder="输入对方 IP，如 192.168.1.5" />' +
              '        <button class="lan-sync-btn-connect">连接</button>' +
              '        <button class="lan-sync-btn-scan-connect">扫码</button>' +
              '      </div>' +
              '      <div class="lan-sync-devices">' + devicesHtml + '</div>'
            : '      <div class="lan-sync-section-title">HTTP 直连（当前不可用）</div>' +
              '      <div class="lan-sync-no-device-hint">当前为 HTTPS 网页，浏览器会拦截到局域网 HTTP 地址的连接；请使用下方「扫码直连」在两台设备间互传</div>';

        // 本机地址信息（IP:端口）——补全卡片信息，PWA 端无服务时显示占位
        var selfAddrHtml = info.ipAddress
            ? '<div class="lan-sync-self-addr">本机地址 <span class="lan-sync-self-addr-val">' + _esc(info.ipAddress) + ':' + _esc(info.port || '18080') + '</span></div>'
            : '<div class="lan-sync-self-addr">本机地址：启动同步后显示</div>';

        var logsHtml = state.logs.map(function (l) {
            return '<div class="lan-sync-log-entry"><span class="lan-sync-log-time">' + l.time + '</span> ' + _esc(l.msg) + '</div>';
        }).join('');
        if (!logsHtml) logsHtml = '<div class="lan-sync-log-empty">暂无日志</div>';

        panelEl.innerHTML =
            '<div class="lan-sync-panel">' +
            '  <div class="lan-sync-header">' +
            '    <button class="lan-sync-back" aria-label="返回">←</button>' +
            '    <span class="lan-sync-title">局域网同步</span>' +
            '  </div>' +
            '  <div class="lan-sync-body">' +
            '    <div class="lan-sync-tip">' + _esc(tipText) + '</div>' +
            (dataOnly ? '' : '    <div class="lan-sync-section">' +
            '      <div class="lan-sync-card">' +
            (running
                ? '<div class="lan-sync-status-dot on"></div>' +
                  '<div class="lan-sync-status-text">' +
                  '  <div class="lan-sync-status-title">本机已就绪</div>' +
                  '  <div class="lan-sync-status-desc">其他设备在「局域网同步」中可以看到这台设备</div>' +
                  '</div>' +
                  '<button class="lan-sync-btn-stop">停止本机同步</button>' +
                  '<div class="lan-sync-qr-wrap">' +
                  (host.LanSyncQR ? _renderQr(info) : '') +
                  '<div class="lan-sync-qr-tip">对方扫码即可连接本机</div>' +
                  '</div>' +
                  selfAddrHtml
                : '<div class="lan-sync-status-text">' +
                  '  <div class="lan-sync-status-title">' + (nativeSync ? '本机同步服务未开启' : '浏览器版无需开启本机服务') + '</div>' +
                  '  <div class="lan-sync-status-desc">' + (nativeSync ? '开启后才能被其他设备发现和连接' : '请让其他设备（APK）开启「本机同步」后手动输入其地址连接，或使用下方「扫码直连」互传') + '</div>' +
                  '</div>' +
                  (nativeSync ? '<button class="lan-sync-btn-start">开启本机同步</button>' : '')) +
            '      </div>' +
            '    </div>' +
            '    <div class="lan-sync-section">' +
            directConnectHtml +
            '    </div>') +
            (wrtcHtml ? '    <div class="lan-sync-section">' +
            '      <div class="lan-sync-section-title">扫码直连或粘贴信令（无需服务端）</div>' +
            '      <div class="lan-sync-wrtc">' + wrtcHtml + '</div>' +
            '    </div>' : '') +
            '    <div class="lan-sync-section">' +
            '      <div class="lan-sync-section-title">传输日志</div>' +
            '      <div class="lan-sync-log">' + logsHtml + '</div>' +
            '    </div>' +
            '  </div>' +
            '</div>';

        // 面板每次重建后必须重新捕获 logArea 引用（innerHTML 重建会丢弃旧节点，
        // 若沿用旧引用，传输日志会追加到已脱离文档的节点上，页面不再显示）
        logArea = panelEl.querySelector('.lan-sync-log');
        logArea.scrollTop = logArea.scrollHeight;
        for (var i = 0; i < previous.length; i++) {
            var field = panelEl.querySelector('.' + previous[i].className);
            if (field) {
                field.value = previous[i].value;
                if (previous[i] === active) {
                    field.focus({ preventScroll: true });
                    field.setSelectionRange(active.selectionStart, active.selectionEnd);
                }
            }
        }
        _bindEvents();
    }

    // ── PWA↔PWA WebRTC 区域渲染 ─────────────────────────────────

    function _renderWrtcSection() {
        var wrtc = state.wrtc;
        var RTC = host.LanSyncWebRTC;

        // 模块未加载
        if (!RTC) {
            return '<div class="lan-sync-wrtc-unsupported">PWA 直连模块未加载</div>';
        }

        // 不支持 WebRTC 时显示提示
        if (!RTC.isSupported()) {
            return '<div class="lan-sync-wrtc-unsupported">此环境无法使用 WebRTC 直连，请更换浏览器或改用文件同步。</div>';
        }

        // 已连接：一步完成发送（不再先弹内容选择框，按内容分按钮）
        if (wrtc.connected) {
            return '<div class="lan-sync-wrtc-connected">' +
                '<div class="lan-sync-wrtc-status">● 已连接' + (wrtc.isInitiator ? '（发起方）' : '（应答方）') + '</div>' +
                '<div class="lan-sync-wrtc-actions">' +
                (dataOnly ? '<button class="lan-sync-wrtc-push" data-mode="data">发送数据</button>' :
                    '<button class="lan-sync-wrtc-push" data-mode="data">发送进度</button>' +
                    '<button class="lan-sync-wrtc-push" data-mode="full">发送全部</button>') +
                '<button class="lan-sync-wrtc-pull">拉取</button>' +
                '<button class="lan-sync-wrtc-close">断开</button>' +
                '</div></div>';
        }

        var UI = host.LanSyncWebRTCUI;
        var manual = '<div class="lan-sync-wrtc-manual">' +
            '<textarea class="lan-sync-wrtc-input" rows="2" maxlength="16384" spellcheck="false" placeholder="粘贴对方的连接或应答信令" aria-label="对方的信令文本"></textarea>' +
            '<button class="lan-sync-wrtc-paste">使用信令</button></div>';

        // 应答方：已生成 answer → 展示应答二维码，供发起方「扫码获取应答」
        if (wrtc.answerText && !wrtc.isInitiator) {
            var answerQr = UI ? UI.renderSignalQr(wrtc.answerText, '请对方点「扫应答码」扫此码，或把下方应答信令发给对方粘贴') : '';
            return answerQr +
                '<div class="lan-sync-wrtc-actions">' +
                '<button class="lan-sync-wrtc-close">取消</button>' +
                '</div>';
        }

        // 发起方：已接受 answer，等待 DataChannel 打开
        if (wrtc.answerText && wrtc.isInitiator) {
            return '<div class="lan-sync-wrtc-scanning">应答已接受，正在建立直连...</div>' +
                '<div class="lan-sync-wrtc-actions">' +
                '<button class="lan-sync-wrtc-close">取消</button>' +
                '</div>';
        }

        // 扫码中（应答方扫 offer / 发起方扫 answer）
        if (wrtc.scanning) {
            return '<div class="lan-sync-wrtc-scanning">正在扫码...</div>' +
                '<div class="lan-sync-wrtc-actions">' +
                '<button class="lan-sync-wrtc-close">取消</button>' +
                '</div>';
        }

        // 等待 answer（发起方已创建/自动生成 offer）
        if (wrtc.offerText) {
            var qrHtml = UI ? UI.renderSignalQr(wrtc.offerText, '让对方扫此码或粘贴你的信令，再由你扫应答码或粘贴对方的应答') : '';
            return qrHtml +
                '<div class="lan-sync-wrtc-actions">' +
                '<button class="lan-sync-wrtc-scan-answer">扫应答码</button>' +
                '<button class="lan-sync-wrtc-scan-offer">扫对方的码</button>' +
                '<button class="lan-sync-wrtc-close">取消</button>' +
                '</div>' + manual;
        }

        // 初始状态
        return '<div class="lan-sync-wrtc-actions">' +
            '<button class="lan-sync-wrtc-create">创建连接</button>' +
            '<button class="lan-sync-wrtc-scan-offer">扫码连接</button>' +
            '</div>' +
            manual;
    }

    // ── PWA↔PWA 事件处理 ─────────────────────────

    function _handleWrtcCreate(silent) {
        var RTC = host.LanSyncWebRTC;
        if (!RTC || !RTC.isSupported()) { addLog('当前环境不支持 WebRTC'); return; }
        var auto = silent === true;
        var session = ++wrtcSession;

        addLog(auto ? '正在生成直连二维码...' : '正在创建 PWA 直连（offer）...');
        state.wrtc.answerText = null;
        RTC.createOffer({ onState: _handleWrtcState }).then(function (result) {
            if (session !== wrtcSession) return;
            state.wrtc.offerText = result.signalText;
            state.wrtc.isInitiator = true;
            addLog('直连信令已生成，请让对方扫码或粘贴');
            _renderPanel();
        }).catch(function (err) {
            if (session !== wrtcSession) return;
            RTC.close();
            state.wrtc.offerText = null;
            state.wrtc.isInitiator = false;
            addLog('创建连接失败：' + (err.message || err));
            _renderPanel();
        });
    }

    function _scanSignal(type) {
        var UI = host.LanSyncWebRTCUI;
        if (!UI) { addLog('直连扫码未就绪，请粘贴信令文本'); return; }
        var session = wrtcSession;
        state.wrtc.scanning = true;
        _renderPanel();
        function scanFailed(err) {
            if (session !== wrtcSession) return;
            state.wrtc.scanning = false;
            addLog('扫码失败：' + (err.message || err) + '，可改用粘贴信令');
            _renderPanel();
        }
        UI.scanQR(function (text) {
            if (session !== wrtcSession) return;
            state.wrtc.scanning = false;
            _acceptSignal(text, type);
        }, scanFailed).catch(scanFailed);
    }

    function _acceptSignal(text, type) {
        var RTC = host.LanSyncWebRTC;
        // 双方都可能在打开面板时自动创建 offer；粘贴时按信令类型切换角色。
        if (!type) {
            var payload = RTC.decodeSignal(text);
            if (!payload || text === state.wrtc.offerText) {
                _toast('请粘贴同一应用中对方生成的完整信令');
                return;
            }
            type = payload.type;
        }
        var isAnswer = type === 'answer';
        var session = ++wrtcSession;
        var request = isAnswer ? RTC.acceptAnswer(text) : RTC.acceptOffer(text, { onState: _handleWrtcState });
        request.then(function (result) {
            if (session !== wrtcSession) return;
            state.wrtc.offerText = null;
            state.wrtc.answerText = isAnswer ? text : result.signalText;
            state.wrtc.isInitiator = isAnswer;
            addLog(isAnswer ? '应答已接受，等待连接...' : '应答已生成，请对方扫码或粘贴');
            _renderPanel();
        }).catch(function (err) {
            if (session !== wrtcSession) return;
            if (!isAnswer) {
                RTC.close();
                state.wrtc.offerText = null;
                state.wrtc.isInitiator = false;
            }
            var msg = '信令配对失败：' + (err.message || err);
            addLog(msg);
            _toast(msg);
            _renderPanel();
        });
    }

    function _handleWrtcState(s) {
        if (s.status === 'open') {
            state.wrtc.connected = true;
            addLog('PWA 直连已建立');
            _renderPanel();
        } else if (s.status === 'closed') {
            _resetWrtc();
            addLog(s.error || '直连已断开');
            _renderPanel();
        } else if (s.status === 'rejected') {
            addLog('已拒绝接收本次传输');
        } else if (s.status === 'importing') {
            addLog('正在导入接收的数据...');
        } else if (s.status === 'imported') {
            _reportImport(s.result, false);
        } else if (s.status === 'import-error') {
            addLog('导入失败：' + (s.error || ''));
        } else if (s.status === 'error') {
            addLog('连接错误：' + (s.error || ''));
        }
    }

    function _reportImport(result, remote) {
        var r = result || {};
        var error = r.error || (r.errors && r.errors[0]);
        if (!error && typeof r.success !== 'number') error = '未收到有效导入结果';
        var failed = !!(r.failed || error);
        var status = failed ? (r.success ? '部分失败' : '失败') : '完成';
        var msg = (remote ? '对方导入' : '导入') + status + '：成功 ' + (r.success || 0) +
            (r.skipped ? '，跳过 ' + r.skipped : '') + (r.failed ? '，失败 ' + r.failed : '') +
            (error ? '，' + (error.message || error.error || error) : '');
        addLog(msg);
        _toast(msg);
    }

    /**
     * 推送数据（WebRTC 直连）：由已连接状态下的「发送进度 / 发送全部」直接触发，
     * 不再弹内容选择框（按钮文案已经表达了发送范围）
     * @param {string} mode 'data' | 'full'
     */
    function _handleWrtcPush(mode) {
        var RTC = host.LanSyncWebRTC;
        if (!RTC) { addLog('PWA 直连未就绪'); return; }
        if (state.transferring) { _toast('正在传输中，请稍候'); return; }
        mode = !dataOnly && mode === 'full' ? 'full' : 'data';
        state.transferring = true;
        var session = wrtcSession;
        addLog(dataOnly ? '正在发送数据...' : mode === 'full' ? '正在发送全部数据（含书籍文件）...' : '正在发送阅读数据（进度 · 书签 · 划线）...');
        var books = dataOnly ? [] : _allBookIds();
        RTC.push(books, { mode: mode }).then(function (result) {
            if (session !== wrtcSession) return;
            addLog('已发出 ' + (result.sent / 1024).toFixed(1) + ' KB，请在对方设备确认接收');
            _toast('已发出，请在对方设备确认接收');
        }).catch(function (err) {
            if (session !== wrtcSession) return;
            addLog('推送失败：' + (err.message || err));
            _toast('推送失败：' + (err.message || err));
        }).finally(function () {
            state.transferring = false;
        });
    }

    function _handleWrtcPull() {
        var RTC = host.LanSyncWebRTC;
        if (!RTC) { addLog('PWA 直连未就绪'); return; }
        if (state.transferring) { addLog('正在传输中，请稍候'); return; }
        state.transferring = true;
        addLog('正在拉取数据...');
        RTC.pull({ mode: dataOnly ? 'data' : state.mode }).then(function () {
            addLog('拉取请求已发送，等待对端响应...');
        }).catch(function (err) {
            addLog('拉取失败：' + (err.message || err));
        }).finally(function () {
            state.transferring = false;
        });
    }

    function _resetWrtc() {
        wrtcSession++;
        var supported = state.wrtc.supported;
        state.wrtc = {
            supported: supported, connected: false, isInitiator: false,
            offerText: null, answerText: null, scanning: false
        };
    }

    function _closeWrtc() {
        _resetWrtc();
        if (host.LanSyncWebRTCUI) host.LanSyncWebRTCUI.stopScan();
        if (host.LanSyncWebRTC) host.LanSyncWebRTC.close();
    }

    function _handleWrtcClose() {
        _closeWrtc();
        addLog('直连已关闭');
        _renderPanel();
    }

    function _allBookIds() {
        var ids = [];
        if (win.BKShelf && typeof win.BKShelf.all === 'function') {
            var shelf = win.BKShelf.all();
            for (var i = 0; i < shelf.length; i++) {
                var rec = shelf[i];
                if (rec) {
                    var bid = rec.bookId || rec.id;
                    if (bid) ids.push(bid);
                }
            }
        }
        return ids;
    }

    function _copyText(text) {
        try {
            if (win.navigator && win.navigator.clipboard && win.navigator.clipboard.writeText) {
                win.navigator.clipboard.writeText(text).then(function () {
                    addLog('信令文本已复制');
                }).catch(function () {
                    _fallbackCopy(text);
                });
            } else {
                _fallbackCopy(text);
            }
        } catch (e) {
            _fallbackCopy(text);
        }
    }

    function _fallbackCopy(text) {
        var box = panelEl.querySelector('.lan-sync-wrtc-copy');
        if (!box) return;
        var ta = box.querySelector('textarea') || document.createElement('textarea');
        ta.className = 'lan-sync-wrtc-output';
        ta.readOnly = true;
        ta.value = text;
        box.appendChild(ta);
        ta.select();
        try {
            if (document.execCommand('copy')) {
                box.removeChild(ta);
                addLog('信令文本已复制');
                return;
            }
        } catch (e) { /* 保留选中的文本，供手动复制 */ }
        addLog('自动复制失败，请手动复制已选中的信令');
    }

    // ── 事件绑定 ──────────────────────────────────────────────────

    function _bindEvents() {
        if (!panelEl) return;

        var backBtn = panelEl.querySelector('.lan-sync-back');
        if (backBtn) backBtn.onclick = function () { hide(); };

        // 停止本机同步（运行中显示在状态卡片内）
        var stopBtn = panelEl.querySelector('.lan-sync-btn-stop');
        if (stopBtn) stopBtn.onclick = _handleStop;

        // 扫码连接（扫对方 bk-sync:// 二维码，直接填入设备列表）
        var scanConnBtn = panelEl.querySelector('.lan-sync-btn-scan-connect');
        if (scanConnBtn) scanConnBtn.onclick = _handleScanConnect;

        // PWA↔PWA WebRTC 事件
        var wrtcCreateBtn = panelEl.querySelector('.lan-sync-wrtc-create');
        if (wrtcCreateBtn) wrtcCreateBtn.onclick = _handleWrtcCreate;

        var wrtcScanOfferBtn = panelEl.querySelector('.lan-sync-wrtc-scan-offer');
        if (wrtcScanOfferBtn) wrtcScanOfferBtn.onclick = function () { _scanSignal('offer'); };

        var wrtcScanAnswerBtn = panelEl.querySelector('.lan-sync-wrtc-scan-answer');
        if (wrtcScanAnswerBtn) wrtcScanAnswerBtn.onclick = function () { _scanSignal('answer'); };

        var pasteBtn = panelEl.querySelector('.lan-sync-wrtc-paste');
        if (pasteBtn) pasteBtn.onclick = function () {
            _acceptSignal(panelEl.querySelector('.lan-sync-wrtc-input').value.trim());
        };

        var wrtcCopyBtns = panelEl.querySelectorAll('.lan-sync-btn-copy');
        for (var ci = 0; ci < wrtcCopyBtns.length; ci++) {
            wrtcCopyBtns[ci].onclick = (function (btn) {
                return function () {
                    var text = btn.getAttribute('data-text') || '';
                    _copyText(text);
                };
            })(wrtcCopyBtns[ci]);
        }

        var wrtcPushBtns = panelEl.querySelectorAll('.lan-sync-wrtc-push');
        for (var wi = 0; wi < wrtcPushBtns.length; wi++) {
            wrtcPushBtns[wi].onclick = function (e) {
                _handleWrtcPush(e.target.getAttribute('data-mode'));
            };
        }

        var wrtcPullBtn = panelEl.querySelector('.lan-sync-wrtc-pull');
        if (wrtcPullBtn) wrtcPullBtn.onclick = _handleWrtcPull;

        var wrtcCloseBtn = panelEl.querySelector('.lan-sync-wrtc-close');
        if (wrtcCloseBtn) wrtcCloseBtn.onclick = _handleWrtcClose;

        var startBtn = panelEl.querySelector('.lan-sync-btn-start');
        if (startBtn) startBtn.onclick = _handleStart;

        var connectBtn = panelEl.querySelector('.lan-sync-btn-connect');
        if (connectBtn) connectBtn.onclick = _handleManualConnect;

        var pushBtns = panelEl.querySelectorAll('.lan-sync-btn-push');
        for (var k = 0; k < pushBtns.length; k++) {
            pushBtns[k].onclick = function (e) {
                var ip = e.target.getAttribute('data-ip');
                var port = parseInt(e.target.getAttribute('data-port'), 10);
                _handlePush(ip, port);
            };
        }
    }

    // ── 事件处理 ──────────────────────────────────────────────────

    function _isNative() {
        return !!(!dataOnly && host.LanSync && host.LanSync.isAvailable && host.LanSync.isAvailable());
    }

    function _handleStart() {
        if (!_isNative()) {
            addLog('当前环境不支持局域网同步服务端');
            _toast('当前环境不支持局域网同步服务端');
            return;
        }
        var session = panelSession;
        addLog('正在开启本机同步...');
        host.LanSync.startServer().then(function (info) {
            if (session !== panelSession) return;
            state.serverRunning = true;
            state.serverInfo = info;
            addLog('本机同步已开启');
            // 自动启动 NSD 发现（仅 APK 环境可用时）
            _startDiscoveryIfNeeded();
            _renderPanel();
        }).catch(function (err) {
            if (session !== panelSession) return;
            addLog('启动失败：' + (err.message || err));
            _toast('启动失败：' + (err.message || err));
            _renderPanel();
        });
    }

    function _handleStop() {
        var LanSync = host.LanSync;
        if (!LanSync) return;
        var session = panelSession;
        // 停止本机同步 = 停止扫描状态机（含周期重扫定时器），避免后台继续空转/自动重启发现
        _scanStop();
        LanSync.stopServer().then(function () {
            if (session === panelSession) _serverStopped('本机同步已关闭');
        }).catch(function (err) {
            if (session === panelSession) addLog('关闭失败：' + (err.message || err));
        });
    }

    function _serverStopped(message) {
        state.serverRunning = false;
        state.serverInfo = null;
        state.devices = [];
        addLog(message);
        _renderPanel();
    }

    function _onServerIdle() {
        if (!_isNative() || !state.serverRunning) return;
        _scanStop();
        _serverStopped('本机同步因长时间空闲已关闭，可重新开启');
    }

    /** 扫码连接：扫对方「本机状态」卡片里的 bk-sync:// 二维码，自动填入并连接 */
    function _handleScanConnect() {
        var UI = host.LanSyncWebRTCUI;
        var QR = host.LanSyncQR;
        if (!UI || !UI.scanQR) { addLog('当前环境不支持扫码'); return; }
        if (!QR || !QR.parseConnectionString) { addLog('连接串解析模块未加载'); return; }

        addLog('正在打开摄像头，扫对方设备上的「扫码连接」二维码...');
        var session = panelSession;
        var handled = false;
        UI.scanQR(function (text) {
            if (handled || session !== panelSession) return;
            handled = true;
            var info = QR.parseConnectionString(text);
            if (!info || !info.ip) {
                addLog('二维码不是书报局域网同步码');
                _toast('二维码不是书报局域网同步码');
                return;
            }
            addLog('已识别 ' + info.ip + ':' + info.port + '，正在连接...');
            host.LanSync.connect(info.ip, info.port).then(function (peer) {
                if (session !== panelSession) return;
                addLog('已连接 ' + peer.name);
                addDevice({ name: peer.name, ip: info.ip, port: info.port });
                // 扫码连接后直接进入发送选择（少一步点「发送」）
                _handlePush(info.ip, info.port);
            }).catch(function (err) {
                if (session !== panelSession) return;
                var msg = _connectErrorText(err, info.ip);
                addLog('连接失败：' + msg);
                _toast('连接失败：' + msg);
                addDevice({ name: '对方设备', ip: info.ip, port: info.port });
            });
        }, function (err) {
            if (session !== panelSession) return;
            addLog('扫码失败：' + (err.message || err));
            _toast('扫码失败：' + (err.message || err));
        }).catch(function (err) {
            addLog('扫码失败：' + (err.message || err));
        });
    }

    /** 解析手动输入的地址：支持 192.168.1.5、192.168.1.5:18080、[fd00::1]:18080、fd00::1 */
    function _parseAddr(addr) {
        addr = String(addr || '').trim();
        if (!addr) return null;
        if (addr.charAt(0) === '[') {
            var close = addr.indexOf(']');
            if (close < 0) return null;
            var hip = addr.substring(1, close);
            if (!hip) return null;
            var rest = addr.substring(close + 1).replace(/^:/, '');
            return { ip: hip, port: parseInt(rest || '18080', 10) || 18080 };
        }
        var firstColon = addr.indexOf(':');
        var lastColon = addr.lastIndexOf(':');
        if (firstColon > -1 && firstColon === lastColon) {
            var port = parseInt(addr.substring(lastColon + 1), 10) || 18080;
            return { ip: addr.substring(0, lastColon), port: port };
        }
        // 裸 IPv6（多个冒号）不加端口
        return { ip: addr, port: 18080 };
    }

    /** 连接失败文案：HTTPS 混合内容 / 通用网络失败给出可操作指引 */
    function _connectErrorText(err, ip) {
        var msg = (err && (err.message || err)) || '未知错误';
        try {
            if (!host.LanSync || !host.LanSync.isNative || !host.LanSync.isNative()) {
                if (host.LanSync && typeof host.LanSync.isMixedContentBlocked === 'function' && host.LanSync.isMixedContentBlocked(ip)) {
                    return 'HTTPS 网页无法直连局域网 HTTP 地址，请改用下方「扫码直连」';
                }
            }
        } catch (e) {}
        if (/failed to fetch|networkerror|load failed/i.test(String(msg))) {
            return '无法连接对方（请确认对方已开启「本机同步」且两台设备在同一 WiFi）';
        }
        return msg;
    }

    function _handleManualConnect() {
        var ipInput = panelEl.querySelector('.lan-sync-input-ip');
        if (!ipInput) return;
        var addr = ipInput.value.trim();
        if (!addr) { _toast('请输入对方 IP'); return; }

        var parsed = _parseAddr(addr);
        if (!parsed || !parsed.ip) { _toast('地址格式不正确'); return; }
        var ip = parsed.ip;
        var port = parsed.port;

        // 配对码已废除：手动输入 IP 后直接连接
        var session = panelSession;
        addLog('正在连接 ' + ip + ':' + port + '...');
        host.LanSync.connect(ip, port).then(function (info) {
            if (session !== panelSession) return;
            addLog('已连接 ' + info.name);
            addDevice({ name: info.name, ip: ip, port: port });
            // 连接成功直接进入发送选择（少一步点「发送」）
            _handlePush(ip, port);
        }).catch(function (err) {
            if (session !== panelSession) return;
            var msg = _connectErrorText(err, ip);
            addLog('连接失败：' + msg);
            _toast('连接失败：' + msg);
        });
    }

    // Toast 提示（失败/操作反馈，与传输日志互补）
    var _toastTimer = null;
    function _toast(msg) {
        try {
            if (!document.getElementById('bk-lan-sync-toast-style')) {
                var st = document.createElement('style');
                st.id = 'bk-lan-sync-toast-style';
                st.textContent =
                    '.bk-lan-sync-toast{position:fixed;left:50%;bottom:90px;transform:translateX(-50%) translateY(12px);' +
                    'background:rgba(0,0,0,.75);color:#FFF;padding:10px 18px;border-radius:8px;font-size:13px;z-index:10001;' +
                    'opacity:0;transition:opacity .25s,transform .25s;pointer-events:none;max-width:80vw;text-align:center}' +
                    '.bk-lan-sync-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}';
                document.head.appendChild(st);
            }
            var previous = document.querySelector('.bk-lan-sync-toast');
            if (previous) previous.remove();
            var el = document.createElement('div');
            el.className = 'bk-lan-sync-toast';
            el.textContent = msg;
            document.body.appendChild(el);
            requestAnimationFrame(function () { el.classList.add('show'); });
            if (_toastTimer) clearTimeout(_toastTimer);
            _toastTimer = setTimeout(function () {
                el.classList.remove('show');
                setTimeout(function () { try { document.body.removeChild(el); } catch (e) {} }, 300);
            }, 2400);
        } catch (e) { /* toast 不影响主流程 */ }
    }

    function _handlePush(ip, port) {
        if (state.transferring) { _toast('正在传输中，请稍候'); return; }
        var session = panelSession;
        // 配对码已废除：发送前先弹「传输内容」选择（仅阅读数据 / 连同书籍文件）
        _askTransferMode('发送到 ' + ip + ':' + port).then(function (mode) {
            if (!mode || session !== panelSession) return; // 用户取消
            _doTransfer(ip, port, mode);
        }).catch(function (err) {
            if (err && err.code === 'cancelled') return; // 用户取消：静默，不弹失败 toast
            addLog('推送失败：' + (err.message || err));
            _toast(err.message || '推送失败');
        });
    }

    /** 执行发送：按钮 loading、成功/失败 toast */
    function _doTransfer(ip, port, mode) {
        state.transferring = true;
        addLog('正在推送数据...');

        // 按钮 loading：所有 push 按钮置灰防重复点击
        var btns = panelEl.querySelectorAll('.lan-sync-btn-push');
        for (var i = 0; i < btns.length; i++) btns[i].classList.add('lan-sync-busy');

        var session = panelSession;
        host.LanSync.push(ip, port, { mode: mode }).then(function (result) {
            if (session !== panelSession) return;
            // 对端拒绝接收：HTTP 200 + cancelled 标记（lan-sync.js _handleUpload 拒绝路径）
            if (result && result.cancelled) {
                addLog('对方拒绝了本次传输');
                _toast('对方拒绝了本次传输');
                return;
            }
            _reportImport(result, true);
        }).catch(function (err) {
            if (session !== panelSession) return;
            var msg = '推送失败：' + _connectErrorText(err, ip);
            addLog(msg);
            _toast(msg); // 真实报错可见，不再只写日志
        }).finally(function () {
            state.transferring = false;
            var busy = panelEl.querySelectorAll('.lan-sync-busy');
            for (var j = 0; j < busy.length; j++) busy[j].classList.remove('lan-sync-busy');
        });
    }

    /**
     * 弹窗选择传输内容。返回 Promise<string>：'data' | 'full'；用户取消→reject { code: 'cancelled' }。
     * 配对码废除后，发送前由用户明确选择内容范围。
     * @param {string} label 提示文案（如「发送到 192.168.1.5:18080」）
     */
    function _askTransferMode(label) {
        return new Promise(function (resolve, reject) {
            if (!host.openDialog) {
                reject(new Error('弹窗系统未就绪'));
                return;
            }
            var html =
                '<div class="lan-sync-code-dialog">' +
                '  <div class="lan-sync-code-dialog-title">选择传输内容</div>' +
                '  <div class="lan-sync-code-dialog-desc">发送给：' + _esc(label) + '</div>' +
                '  <div class="lan-sync-code-dialog-modes">' +
                '    <button class="lan-sync-mode-btn" data-mode="data">仅阅读数据（进度 · 书签 · 划线）</button>' +
                '    <button class="lan-sync-mode-btn" data-mode="full">连同书籍文件一起</button>' +
                '  </div>' +
                '  <div class="lan-sync-code-dialog-actions">' +
                '    <button class="lan-sync-code-dialog-cancel">取消</button>' +
                '  </div>' +
                '</div>';
            var dlg = host.openDialog({
                id: 'bk-lan-sync-mode-dialog',
                html: html,
                onClose: function () {
                    // 系统返回键/点遮罩关闭：视为取消（settled 守卫防重入）
                    _done(null, true);
                }
            });
            if (!dlg) {
                reject(new Error('内容选择弹窗已打开'));
                return;
            }
            var settled = false;
            modeDialog = dlg;
            function _done(mode, fromOnClose) {
                if (settled) return;
                settled = true;
                modeDialog = null;
                if (mode) {
                    resolve(mode);
                } else {
                    reject({ code: 'cancelled' });
                }
                if (!fromOnClose) {
                    try { dlg.close(); } catch (e) {}
                }
            }
            var modeBtns = dlg.mask.querySelectorAll('.lan-sync-mode-btn');
            for (var i = 0; i < modeBtns.length; i++) {
                modeBtns[i].addEventListener('click', function (e) {
                    _done(e.target.getAttribute('data-mode'));
                });
            }
            var cancelBtn = dlg.mask.querySelector('.lan-sync-code-dialog-cancel');
            if (cancelBtn) cancelBtn.addEventListener('click', function () { _done(null); });
        });
    }

    // ── 公开 API ──────────────────────────────────────────────────

    function show() {
        _ensurePanel();
        if (panelEl.style.display !== 'none') return; // 幂等：已显示时不重复 push 回退栈
        // 初始化 WebRTC 支持状态
        if (host.LanSyncWebRTC) {
            state.wrtc.supported = host.LanSyncWebRTC.isSupported();
        }
        panelEl.style.display = '';
        // 注册到 backStack：系统返回键关闭面板（对齐 data-sync-page/mark-panel 模式）
        if (host.backStack) {
            _inBackStack = true;
            host.backStack.push(function () {
                _inBackStack = false;
                hide();
            });
        }
        // 扫描反馈状态复位（重新打开面板时重新提示）
        _degradeNotified = false;
        _discoveryFailNotified = false;
        addLog('面板已打开');
        // 打开面板即自动启动服务端（仅 APK；PWA 端仅作为客户端）
        _autoStartServer();
        // 浏览器版：自动生成直连二维码（省去「创建连接」一步）
        _autoPrepareWrtc();
    }

    /**
     * 浏览器版（无本机 HTTP 服务）打开面板即自动生成 WebRTC offer 二维码：
     * 直接展示「让对方扫我」的二维码，省掉一次「创建连接」点击；
     * APK 端有 HTTP 服务端 + 本机二维码，不自动生成，避免同屏两个二维码混淆。
     */
    function _autoPrepareWrtc() {
        if (_isNative()) return;
        var RTC = host.LanSyncWebRTC;
        if (!RTC || !RTC.isSupported()) return;
        var w = state.wrtc;
        if (w.connected || w.offerText || w.answerText || w.scanning) return;
        _handleWrtcCreate(true);
    }

    /**
     * 打开面板时自动启动同步服务端。
     * 先用 getStatus 校准状态（解决 Java 层 10 分钟空闲自动关闭、进程被杀等
     * 导致的 JS 状态与原生实际状态不一致），再决定是否调用 startServer。
     */
    function _autoStartServer() {
        var LanSync = host.LanSync;
        if (!_isNative()) return; // PWA 端：仅作为客户端，跳过
        var session = panelSession;

        // 1. 校准：向原生层查询真实服务状态，同步 UI 与 state
        LanSync.getStatus().then(function (st) {
            if (session !== panelSession) return;
            if (st && st.running) {
                state.serverRunning = true;
                state.serverInfo = st;  // {port, ipAddress}
                _renderPanel();
                _startDiscoveryIfNeeded();
            } else {
                state.serverRunning = false;
                state.serverInfo = null;
                _renderPanel();
                // 2. 未运行 → 自动启动
                _handleStart();
            }
        }).catch(function () {
            // 查询失败（桥不可用等）→ 保守不自动启动，交由用户手动点击
            if (session === panelSession) _renderPanel();
        });
    }

    /** 服务已运行时补开 NSD 自动发现（幂等；面板打开期间持续扫描） */
    function _startDiscoveryIfNeeded() {
        if (!_isNative() || !host.LanSync.discover) return;
        _scanStart();
    }

    // ── NSD 扫描状态机（P0-1/P1-1/P1-2/P2）──────────────────────────────

    /** 启动扫描：设置 handler + 状态 + 定时器（幂等，重复调用仅重发 discover） */
    function _scanStart() {
        var LanSync = host.LanSync;
        if (!LanSync || !LanSync.discover) return;
        var session = panelSession;

        // 面板未显示时不扫描
        if (panelEl && panelEl.style.display === 'none') return;

        // 首次进入或重扫：重置快速重试计数
        if (!state.scan.scanning) {
            _scanFastRetries = 0;
        }
        state.scan.scanning = true;
        _renderPanel();

        LanSync.discover(function (device) {
            if (session === panelSession && state.serverRunning && device) addDevice(device);
        }).catch(function (err) {
            if (session !== panelSession || !state.serverRunning) return;
            // 环境/桥错误：停止扫描状态，避免一直转
            state.scan.scanning = false;
            _clearScanTimer();
            addLog('自动发现不可用：' + ((err && (err.message || err)) || '未安装原生同步插件'));
            _renderPanel();
        });

        // P0-1：若 5s 内无任何发现回调，重试一轮（限快速重试次数）
        _clearScanTimer();
        _scanTimer = setTimeout(function () {
            _scanTimer = null;
            _handleScanRoundEmpty();
        }, SCAN_RETRY_MS);
    }

    /** 一轮扫描无任何设备（5s 超时）：快速重试 / 周期重扫 / 降级提示 */
    function _handleScanRoundEmpty() {
        if (!state.scan.scanning) return; // 已停止（hide/stop/发现过设备）
        state.scan.consecutiveEmptyRounds++;

        // P2：连续空轮达到阈值 → 提示手动输入 IP / 扫码降级（只提示一次）
        if (state.scan.consecutiveEmptyRounds >= SCAN_EMPTY_DEGRADE_THRESHOLD && !_degradeNotified) {
            _degradeNotified = true;
            _toast('未发现设备，可手动输入对方 IP 或用「扫码」连接');
        }

        // P0-1：快速重试优先（限次）；超限后进入 15s 周期重扫（P1-2：一直扫）
        if (_scanFastRetries < SCAN_FAST_RETRY_MAX) {
            _scanFastRetries++;
            _scanStart();
        } else {
            _scanScheduleNext();
        }
    }

    /** P1-2：周期重扫（15s 一轮，面板打开期间一直扫） */
    function _scanScheduleNext() {
        _clearScanTimer();
        _scanTimer = setTimeout(function () {
            _scanTimer = null;
            if (state.scan.scanning) {
                _scanFastRetries = 0; // 新周期重新给快速重试额度
                _scanStart();
            }
        }, SCAN_PERIOD_MS);
    }

    /** 发现设备：停止当前扫描反馈（设备已入列，无需继续转圈） */
    function _scanOnDeviceFound() {
        state.scan.consecutiveEmptyRounds = 0; // P2：出现设备即重置空轮计数
        _degradeNotified = false;
        _discoveryFailNotified = false;
        if (!state.scan.scanning) return;
        state.scan.scanning = false;
        state.scan.lastResultAt = Date.now();
        _clearScanTimer();
        _renderPanel();
    }

    /**
     * 原生 NSD 发现启动失败回调（Java 层 onStartDiscoveryFailed 转发）。
     * 停止扫描转圈并提示降级方式，避免 UI 一直显示“正在扫描”但永远不会出结果。
     */
    function _onDiscoveryFailed(errorCode) {
        if (!state.serverRunning) return;
        state.scan.scanning = false;
        state.scan.consecutiveEmptyRounds = 0;
        _clearScanTimer();
        addLog('自动发现启动失败' + (errorCode !== undefined && errorCode !== null ? '（错误码 ' + errorCode + '）' : '') + '，可手动输入 IP 或用「扫码」连接');
        if (!_discoveryFailNotified) {
            _discoveryFailNotified = true;
            _toast('自动发现不可用，请手动输入对方 IP 或用「扫码」连接');
        }
        _renderPanel();
        // 面板仍打开时安排一次延迟重试（WiFi 切换等瞬时失败可自愈；不重复弹提示）
        _clearScanTimer();
        _scanTimer = setTimeout(function () {
            _scanTimer = null;
            if (panelEl && panelEl.style.display !== 'none' && _isNative() && state.serverRunning) {
                _scanFastRetries = 0;
                _scanStart();
            }
        }, SCAN_PERIOD_MS * 2);
    }

    /** 停止扫描（hide/_handleStop 时清理） */
    function _scanStop() {
        state.scan.scanning = false;
        state.scan.consecutiveEmptyRounds = 0;
        _degradeNotified = false;
        _clearScanTimer();
        var LanSync = host.LanSync;
        if (LanSync && LanSync.stopDiscovery) {
            LanSync.stopDiscovery().catch(function () {});
        }
    }

    function _clearScanTimer() {
        if (_scanTimer) {
            clearTimeout(_scanTimer);
            _scanTimer = null;
        }
    }

    function hide() {
        if (!panelEl || panelEl.style.display === 'none') return;
        panelSession++;
        panelEl.style.display = 'none';
        if (modeDialog) modeDialog.close();
        _closeWrtc();
        if (!dataOnly) {
            _scanStop();
            if (_isNative()) host.LanSync.stopServer().catch(function (err) {
                addLog('关闭本机服务失败：' + (err.message || err));
            });
        }
        state.serverRunning = false;
        state.serverInfo = null;
        state.devices = [];
        panelEl.textContent = '';
        logArea = null;
        // 主动关闭（返回按钮等）：面板已隐藏，直接 discard 即可
        if (_inBackStack && host.backStack) {
            _inBackStack = false;
            host.backStack.discard();
        }
    }

    function addLog(msg) {
        var time = new Date();
        var ts = ('0' + time.getHours()).slice(-2) + ':' + ('0' + time.getMinutes()).slice(-2);
        state.logs.push({ time: ts, msg: msg });
        if (state.logs.length > 100) state.logs.shift();

        if (logArea) {
            var entry = document.createElement('div');
            entry.className = 'lan-sync-log-entry';
            entry.innerHTML = '<span class="lan-sync-log-time">' + ts + '</span> ' + _esc(msg);
            logArea.appendChild(entry);
            logArea.scrollTop = logArea.scrollHeight;
        }
    }

    function addDevice(device) {
        // 去重（命中已有设备：仍视为一次“发现到设备”，重置空轮计数并停止扫描反馈）
        for (var i = 0; i < state.devices.length; i++) {
            if (state.devices[i].ip === device.ip) {
                state.devices[i] = device;
                _scanOnDeviceFound();
                _renderPanel();
                return;
            }
        }
        state.devices.push(device);
        // 设备出现即视为扫描有结果
        _scanOnDeviceFound();
        _renderPanel();
    }

    /** 移除设备：支持按 ip 或按 name（NSD onServiceLost 只有服务名） */
    function removeDevice(ip, name) {
        var before = state.devices.length;
        state.devices = state.devices.filter(function (d) {
            if (ip) return d.ip !== ip;
            if (name) return d.name !== name;
            return true;
        });
        if (state.devices.length !== before) _renderPanel();
    }

    function getState() {
        return {
            serverRunning: state.serverRunning,
            serverInfo: state.serverInfo,
            devices: state.devices.slice(),
            logs: state.logs.slice(),
            mode: state.mode,
            transferring: state.transferring,
            wrtc: {
                supported: state.wrtc.supported,
                connected: state.wrtc.connected,
                isInitiator: state.wrtc.isInitiator,
                offerText: state.wrtc.offerText,
                answerText: state.wrtc.answerText,
                scanning: state.wrtc.scanning
            }
        };
    }

    /** 扫描状态机查询（测试/调试用） */
    function getScanState() {
        return {
            scanning: state.scan.scanning,
            lastResultAt: state.scan.lastResultAt,
            consecutiveEmptyRounds: state.scan.consecutiveEmptyRounds
        };
    }

    // 测试辅助：手动置扫描状态（仅供 UI 单测驱动渲染）
    function _setScanning(v) {
        state.scan.scanning = !!v;
        _renderPanel();
    }

    // 测试辅助：手动触发一轮空扫（等价于 5s 无发现回调）
    function _handleScanRoundEmptyForTest() {
        _handleScanRoundEmpty();
    }

    // 测试辅助：手动标记一轮空扫（等价于 5s 无发现回调，不触发重扫链）
    function _markScanRoundEmptyForTest() {
        if (!state.scan.scanning) return;
        state.scan.consecutiveEmptyRounds++;
    }

    // 测试辅助：清空当前扫描定时器（防测试进程挂起）
    function _clearScanTimerForTest() {
        _clearScanTimer();
    }

    function setMode(mode) {
        state.mode = mode;
    }

    // ── 工具 ──────────────────────────────────────────────────────

    function _renderQr(info) {
        try {
            var connStr = host.LanSyncQR.buildConnectionString({
                ip: info.ipAddress,
                port: info.port
            });
            var qr = host.LanSyncQR.render(connStr);
            return '<div class="lan-sync-qr"><div class="lan-sync-qr-label">扫码连接</div>' + qr.html + '</div>';
        } catch (e) {
            return '';
        }
    }

    function _esc(s) {
        if (!s) return '';
        var div = document.createElement('div');
        div.textContent = s;
        return div.innerHTML;
    }

    // ── 导出 ──────────────────────────────────────────────────────
    host.LanSyncPanel = {
        show: show,
        hide: hide,
        addLog: addLog,
        addDevice: addDevice,
        removeDevice: removeDevice,
        getState: getState,
        setMode: setMode,
        getScanState: getScanState,
        _onDiscoveryFailed: _onDiscoveryFailed,
        _onServerIdle: _onServerIdle,
        _setScanning: _setScanning,
        _handleScanRoundEmpty: _handleScanRoundEmpty,
        _handleScanRoundEmptyForTest: _handleScanRoundEmptyForTest,
        _markScanRoundEmptyForTest: _markScanRoundEmptyForTest,
        _clearScanTimerForTest: _clearScanTimerForTest
    };

})(window);
