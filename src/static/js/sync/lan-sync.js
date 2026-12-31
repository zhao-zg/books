/**
 * lan-sync.js — 局域网同步核心 API
 *
 * 客户端 API（APK + PWA 均可用）：
 *   - connect(ip, port)          → GET /info，返回对端设备信息
 *   - pull(ip, port, opts)       → GET /download → importFromZip 合并
 *   - push(ip, port, opts)       → generateZipBytes → POST /upload（multipart）
 *   - discover(handler)          → APK：NSD 自动发现对端（回调 onDeviceFound）
 *   - stopDiscovery()           → 停止 NSD 发现
 *
 * 服务端 JS 桥梁（仅 APK，被 NanoHTTPD 通过 evaluateJs 调用）：
 *   - _handleInfo(requestId)           → 收集设备信息 → deliverResult
 *   - _handleDownload(mode, books, id, ip) → 确认发送 → generateZipBytes → base64 → deliverResult
 *   - _handleUpload(base64Zip, id, senderName) → 接收确认 → importFromZip → deliverResult
 *   - _onDeviceFound(json)             → NSD 发现回调 → 转发给 discover handler
 *
 * 依赖：
 *   - BK.SyncCore.generateZipBytes / importFromZip (sync-core.js)
 *   - Capacitor.Plugins.LanSync (仅 APK)
 *
 * 挂载：window.BK.LanSync
 */
(function (win) {
    'use strict';

    var _discoverHandler = null;
    var _pendingConfirm = null;
    var _serverStopped = false;

    /**
     * 提取可用于 URL 的 host：IPv6 字面量必须加方括号（其他情况原样返回）
     * @param {string} ip
     * @returns {string}
     */
    function formatHost(ip) {
        ip = String(ip == null ? '' : ip).trim();
        if (ip.charAt(0) === '[' && ip.charAt(ip.length - 1) === ']') {
            ip = ip.substring(1, ip.length - 1);
        }
        var zoneIdx = ip.indexOf('%');
        if (zoneIdx > -1) ip = ip.substring(0, zoneIdx);
        return ip.indexOf(':') > -1 ? '[' + ip + ']' : ip;
    }

    function _buildUrl(ip, port) {
        // 扫码、手输和发现都走同一边界。只接受 IP 字面量，不跟随重定向到其他主机。
        var host = formatHost(ip);
        var n = Number(port || 18080);
        var invalid = new Error('请使用局域网 IP 和有效端口，或改用扫码直连');
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw invalid;
        if (!/^(?:\d{1,3}\.){3}\d{1,3}$|^\[[a-f\d:.]+\]$/i.test(host)) throw invalid;
        var url;
        try { url = new URL('http://' + host + ':' + n); } catch (_) { throw invalid; }
        if (!/^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|\[::1\]$|\[(?:f[cd][a-f\d]{2}|fe[89ab][a-f\d]):)/i.test(url.hostname)) throw invalid;
        return url.origin;
    }

    /**
     * 浏览器 HTTPS 页面直连局域网 HTTP 地址会被作为混合内容拦截；
     * APK WebView（原生容器，已开启 allowMixedContent）不走此限制。
     */
    function isMixedContentBlocked(ip) {
        try {
            if (!win.location || win.location.protocol !== 'https:') return false;
            if (LanSync.isNative()) return false;
            var host = String(ip || '').trim().replace(/^\[|\]$/g, '');
            host = host.split('%')[0];
            if (!host) return false;
            if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
            return true;
        } catch (e) {
            return false;
        }
    }

    var LanSync = {
        // ── 环境检测 ──────────────────────────────────────────────────

        isAvailable: function () {
            return !!(win.Capacitor && win.Capacitor.Plugins && win.Capacitor.Plugins.LanSync);
        },

        isNative: function () {
            return this.isAvailable();
        },

        // ── 服务端（APK only）──────────────────────────────────────────

        startServer: function () {
            if (!this.isAvailable()) return Promise.reject(new Error('仅 APK 端可用'));
            _serverStopped = false;
            return win.Capacitor.Plugins.LanSync.startServer().catch(function (err) {
                _serverStopped = true;
                throw err;
            });
        },

        stopServer: function () {
            _serverStopped = true;
            if (_pendingConfirm) _pendingConfirm.close();
            if (!this.isAvailable()) return Promise.reject(new Error('仅 APK 端可用'));
            return win.Capacitor.Plugins.LanSync.stopServer();
        },

        getStatus: function () {
            if (!this.isAvailable()) return Promise.reject(new Error('仅 APK 端可用'));
            return win.Capacitor.Plugins.LanSync.getStatus();
        },

        // ── 客户端（APK + PWA）─────────────────────────────────────────

        connect: async function (ip, port) {
            var url = _buildUrl(ip, port) + '/info';
            return win.fetch(url, { cache: 'no-store', redirect: 'error', credentials: 'omit' }).then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            });
        },

        pull: async function (ip, port, opts) {
            opts = opts || {};
            var mode = opts.mode || 'data';
            var booksParam = opts.books ? '&books=' + win.encodeURIComponent(opts.books.join(',')) : '';
            var url = _buildUrl(ip, port) + '/download?mode=' + win.encodeURIComponent(mode) + booksParam;

            return win.fetch(url, { cache: 'no-store', redirect: 'error', credentials: 'omit' }).then(function (res) {
                if (!res.ok) {
                    if (res.status === 403) throw new Error('对方拒绝发送或不允许此网络访问');
                    throw new Error('HTTP ' + res.status);
                }
                return res.arrayBuffer();
            }).then(function (buffer) {
                if (!win.BK || !win.BK.SyncCore || !win.BK.SyncCore.importFromZip) {
                    throw new Error('importFromZip 未就绪');
                }
                return win.BK.SyncCore.importFromZip(buffer);
            });
        },

        push: async function (ip, port, opts) {
            var url = _buildUrl(ip, port) + '/upload';
            opts = opts || {};
            var mode = opts.mode || 'data';
            var bookIds = opts.books || [];

            if (!win.BK || !win.BK.SyncCore || !win.BK.SyncCore.generateZipBytes) {
                return Promise.reject(new Error('generateZipBytes 未就绪'));
            }

            // SyncCore 签名：generateZipBytes(mode, { bookIds })——mode 在前，books 为空时自动取书架全部
            return win.BK.SyncCore.generateZipBytes(mode, { bookIds: bookIds }).then(function (zipBytes) {
                // multipart 上传：Blob 保持二进制，NanoHTTPD 走临时文件分支，避免 UTF-8 字符串化损坏 ZIP
                var form = new FormData();
                form.append('file', new Blob([zipBytes], { type: 'application/zip' }), 'sync.zip');
                form.append('name', _getDeviceName());
                return win.fetch(url, {
                    method: 'POST',
                    redirect: 'error', credentials: 'omit',
                    body: form
                }).then(function (res) {
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    return res.json();
                });
            });
        },

        // ── NSD 发现（仅 APK）────────────────────────────────────────

        discover: function (handler) {
            _discoverHandler = typeof handler === 'function' ? handler : null;
            if (!this.isAvailable()) return Promise.reject(new Error('仅 APK 端可用'));
            return win.Capacitor.Plugins.LanSync.discover();
        },

        stopDiscovery: function () {
            _discoverHandler = null;
            if (!this.isAvailable()) return Promise.reject(new Error('仅 APK 端可用'));
            // 老 APK 没有 stopDiscover，stopServer 仍会清理发现。
            var plugin = win.Capacitor.Plugins.LanSync;
            return plugin.stopDiscover ? plugin.stopDiscover() : Promise.resolve();
        },

        // 被 Java NSD DiscoveryListener 通过 evaluateJs 调用（仅 APK）
        _onDeviceFound: function (deviceJson) {
            var device = null;
            try {
                device = JSON.parse(deviceJson);
            } catch (e) {
                return;
            }
            if (_discoverHandler) _discoverHandler(device);
        },

        // ── JS 桥（被 Java evaluateJs 调用，仅 APK）──────────────────

        _handleInfo: function (requestId) {
            // 设备发现无需同意，不能在此返回书名或 ID。保留空数组兼容旧客户端。
            var info = {
                name: _getDeviceName(),
                version: (win.BK_APP_VERSION || ''),
                books: []
            };

            var json = JSON.stringify(info);
            _deliverResult(requestId, json);
        },

        _handleDownload: function (mode, booksStr, requestId, remoteIp) {
            if (!win.BK || !win.BK.SyncCore || !win.BK.SyncCore.generateZipBytes) {
                _deliverResult(requestId, JSON.stringify({ error: 'generateZipBytes 未就绪' }));
                return Promise.resolve();
            }

            mode = mode === 'full' ? 'full' : 'data';
            return _askTransferConfirm(remoteIp, mode).then(function (accepted) {
                if (!accepted) {
                    _deliverResult(requestId, JSON.stringify({ cancelled: true, error: '对方拒绝发送' }));
                    return;
                }
                // 未指定书籍时由 SyncCore 收集全部。
                var bookIds = booksStr ? booksStr.split(',').filter(Boolean) : [];
                return win.BK.SyncCore.generateZipBytes(mode, { bookIds: bookIds }).then(function (bytes) {
                    _deliverResult(requestId, _bytesToBase64(bytes));
                });
            }).catch(function (err) {
                _deliverResult(requestId, JSON.stringify({ error: err.message }));
            });
        },

        _handleUpload: function (base64Zip, requestId, senderName) {
            if (!win.BK || !win.BK.SyncCore || !win.BK.SyncCore.importFromZip) {
                _deliverResult(requestId, JSON.stringify({ success: 0, failed: 0, errors: ['importFromZip 未就绪'] }));
                return Promise.resolve();
            }

            // 接收确认：去除配对码后，接收确认框作为唯一安全网（防误收/恶意推送）
            return _askTransferConfirm(senderName).then(function (accepted) {
                if (!accepted) {
                    _deliverResult(requestId, JSON.stringify({ success: 0, failed: 0, errors: ['接收被拒绝'], cancelled: true }));
                    return;
                }
                var buffer = _base64ToArrayBuffer(base64Zip);
                return win.BK.SyncCore.importFromZip(buffer).then(function (result) {
                    _deliverResult(requestId, JSON.stringify(result));
                });
            }).catch(function (err) {
                _deliverResult(requestId, JSON.stringify({
                    success: 0, failed: 0, errors: [err.message || String(err)]
                }));
            });
        }
    };

    // ── 内部工具 ──────────────────────────────────────────────────

    function _getDeviceName() {
        try {
            var name = win.localStorage.getItem('bk_device_name');
            if (name) return name;
        } catch (e) {}
        return '书报-' + (_shortId());
    }

    function _shortId() {
        var id = '';
        var chars = '0123456789ABCDEF';
        for (var i = 0; i < 4; i++) {
            id += chars[Math.floor(Math.random() * chars.length)];
        }
        return id;
    }

    function _deliverResult(requestId, data) {
        if (win.Capacitor && win.Capacitor.Plugins && win.Capacitor.Plugins.LanSync) {
            win.Capacitor.Plugins.LanSync.deliverResult({ requestId: requestId, data: data });
        }
    }

    function _bytesToBase64(bytes) {
        if (bytes.byteLength > 50 * 1024 * 1024) throw new Error('传输包超过 50 MiB，请仅同步阅读数据');
        var chunks = [];
        for (var i = 0; i < bytes.length; i += 8192) {
            chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
        }
        return win.btoa(chunks.join(''));
    }

    function _base64ToArrayBuffer(base64) {
        var binary = win.atob(base64);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }

    /**
     * 本机确认来自局域网的推送或拉取请求。
     * 返回 Promise<boolean>：接受→true，拒绝/取消/超时→false。
     * @param {string} [senderName] 对端设备名或 IP
     * @param {string} [mode] 拉取请求的导出范围，省略则为推送请求
     */
    function _askTransferConfirm(senderName, mode) {
        return new Promise(function (resolve) {
            if (_serverStopped || _pendingConfirm || !win.BK || !win.BK.openDialog) {
                // 弹窗系统不可用（理论不该发生）→ 保守拒绝
                resolve(false);
                return;
            }
            var shown = senderName ? _esc(senderName) : '';
            var desc = mode ? (shown || '其他设备') + ' 请求获取本机' + (mode === 'full' ? '全部数据（含书籍文件）' : '阅读数据') :
                (shown ? '来自「' + shown + '」的传输数据' : '收到一条传输数据');
            var html =
                '<div class="lan-sync-code-dialog">' +
                '  <div class="lan-sync-code-dialog-title">' + (mode ? '允许对方拉取？' : '接收传输？') + '</div>' +
                '  <div class="lan-sync-code-dialog-desc">' + desc + '</div>' +
                '  <div class="lan-sync-code-dialog-actions">' +
                '    <button class="lan-sync-code-dialog-cancel">拒绝</button>' +
                '    <button class="lan-sync-code-dialog-ok">' + (mode ? '发送' : '接收') + '</button>' +
                '  </div>' +
                '</div>';
            var dlg = win.BK.openDialog({
                id: 'bk-lan-sync-receive-dialog',
                html: html,
                onClose: function () {
                    // 系统返回键/点遮罩关闭：视为拒绝。栈条目已被 pop，不再调 dlg.close()
                    _done(false, true);
                }
            });
            if (!dlg) {
                // 已存在同 id 弹窗（上次未关）→ 保守拒绝
                resolve(false);
                return;
            }
            var settled = false;
            _pendingConfirm = dlg;
            // 在原生桥 90 秒的等待期限前结束确认，避免请求超时后才误点接收。
            var timer = setTimeout(function () { _done(false); }, 60000);
            /**
             * @param {boolean} ok
             * @param {boolean} [fromOnClose] true=由 onClose 触发（back 键/点遮罩），此时不可再调 dlg.close()
             */
            function _done(ok, fromOnClose) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                _pendingConfirm = null;
                resolve(ok);
                if (!fromOnClose) {
                    try { dlg.close(); } catch (e) {}
                }
            }
            var cancelBtn = dlg.mask.querySelector('.lan-sync-code-dialog-cancel');
            if (cancelBtn) cancelBtn.addEventListener('click', function () { _done(false); });
            var okBtn = dlg.mask.querySelector('.lan-sync-code-dialog-ok');
            if (okBtn) okBtn.addEventListener('click', function () { _done(true); });
        });
    }

    function _esc(s) {
        if (!s) return '';
        var div = win.document.createElement('div');
        div.textContent = s;
        return div.innerHTML;
    }

    // ── 导出 ──────────────────────────────────────────────────────
    win.BK = win.BK || {};
    LanSync.formatHost = formatHost;
    LanSync.isMixedContentBlocked = isMixedContentBlocked;
    win.BK.LanSync = LanSync;

})(window);
