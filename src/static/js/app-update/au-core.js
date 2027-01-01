    // ==================== AppUpdate 对象 ====================

    var AppUpdate = {
        config: {
            versionUrl: null,
            currentVersion: null,
            get mirrors() {
                return (window.BK_SERVERS && window.BK_SERVERS.github_mirrors) || [];
            }
        },
        isCapacitor: false,

        init: function() {
            this.isCapacitor = window.Capacitor && window.Capacitor.isNativePlatform();
            if (!this.isCapacitor) return;
            console.log('[更新] 初始化更新模块');
            this.cleanupOldApks();
            // ★ 未开启自动检查更新时，跳过 loadConfig 网络请求
            var _shouldNetwork = window.BK && window.BK.shouldAllowNetworkRequest && window.BK.shouldAllowNetworkRequest();
            if (_shouldNetwork) {
                this._configReady = this.loadConfig();
                var self = this;
                setTimeout(function() { AppUpdate.silentCheckUpdate(); }, 2000);
            } else {
                // 尝试从缓存读取版本号，不发网络请求
                var cached = null;
                try { cached = localStorage.getItem('bk_apk_version'); } catch(e) {}
                if (cached) this.config.currentVersion = cached;
                this._configReady = Promise.resolve();
            }
        },

        cleanupOldApks: async function() {
            var Filesystem = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem;
            if (!Filesystem) return;
            var dirs = [
                { dir: 'EXTERNAL', path: 'Download' },
                { dir: 'CACHE',    path: 'downloads' },
                { dir: 'DATA',     path: 'downloads' }
            ];
            for (var i = 0; i < dirs.length; i++) {
                try {
                    var result = await Filesystem.readdir({ path: dirs[i].path, directory: dirs[i].dir });
                    var files = result && result.files;
                    if (!files) continue;
                    for (var j = 0; j < files.length; j++) {
                        var entry = files[j];
                        var name = typeof entry === 'string' ? entry : (entry && entry.name);
                        if (name && name.endsWith('.apk')) {
                            try {
                                await Filesystem.deleteFile({ path: dirs[i].path + '/' + name, directory: dirs[i].dir });
                                console.log('[更新] 已清理旧 APK:', name);
                            } catch (e) { /* 删除失败忽略 */ }
                        }
                    }
                } catch (e) { /* 目录不存在忽略 */ }
            }
        },

        loadConfig: function() {
            var self = this;
            var cached = null;
            try { cached = localStorage.getItem('bk_apk_version'); } catch(e) {}
            if (cached) {
                self.config.currentVersion = cached;
                return Promise.resolve();
            }
            return fetch('./app_config.json', { cache: 'no-cache' })
                .then(function(response) {
                    if (!response.ok) throw new Error('HTTP ' + response.status);
                    return response.text();
                })
                .then(function(text) {
                    if (!text || !text.trim()) throw new Error('empty response');
                    var config = JSON.parse(text);
                    self.config.currentVersion = config.version;
                })
                .catch(function(error) {
                    console.warn('[更新] 加载配置失败（已忽略）:', error.message || error);
                    // ★ 请求失败：清理竞速缓存，下次请求重新竞速
                    if (window.BK && window.BK.RaceFastest) {
                        window.BK.RaceFastest.invalidateVersion();
                    }
                });
        },

        compareVersion: function(v1, v2) {
            if (v1 === '未知' || v2 === '未知') return null;
            var parts1 = v1.replace('v', '').split('.').map(function(n) { return parseInt(n) || 0; });
            var parts2 = v2.replace('v', '').split('.').map(function(n) { return parseInt(n) || 0; });
            for (var i = 0; i < Math.max(parts1.length, parts2.length); i++) {
                var p1 = parts1[i] || 0, p2 = parts2[i] || 0;
                if (p1 > p2) return 1;
                if (p1 < p2) return -1;
            }
            return 0;
        },

        // P3-2: 下载竞速——speedtest.bin 带宽测速，独立于 version 竞速
        _selectFastestMirror: async function(url, onProgress) {
            var mirrors = this.config.mirrors || [];
            
            // ★ 收集候选 CF 服务器 URL 列表
            // 从原始 URL 提取 APK 文件名，从 CF 服务器列表竞速选最优
            var cfServers = (window.BK_SERVERS && window.BK_SERVERS.cloudflare) || [];
            if (cfServers.length === 0) {
                console.log('[更新] 无 CF 服务器列表，使用原 URL');
                return url;
            }
            
            // 单 CF 服务器无需竞速，直接拼接
            var filename = url.split('/').pop();
            if (cfServers.length === 1) {
                var directUrl = cfServers[0].replace(/\/+$/, '') + '/' + filename;
                console.log('[更新] 单 CF 服务器，直接使用: ' + directUrl);
                return directUrl;
            }
            
            if (onProgress) onProgress('正在测速选最优线路...', 0, 0, 0);
            
            // ★ 使用全局下载竞速：speedtest.bin 测速，选带宽最高的 CF 服务器
            var Race = window.BK && window.BK.RaceFastest;
            if (Race) {
                try {
                    var result = await Race.download(cfServers);
                    var bestUrl = result.serverUrl.replace(/\/+$/, '') + '/' + filename;
                    console.log('[更新] 下载竞速完成，最优: ' + bestUrl);
                    return bestUrl;
                } catch (e) {
                    console.warn('[更新] 下载竞速失败，使用原 URL:', e.message);
                    return url;
                }
            }
            
            // 兜底：无 RaceFastest 时直接用原 URL
            console.log('[更新] RaceFastest 不可用，使用原 URL');
            return url;
        },

        _downloadAndSave: async function(downloadUrl, filename, onProgress) {
            var Filesystem = window.Capacitor.Plugins.Filesystem;
            if (onProgress) onProgress('正在下载...', 10, 0, 0);
            var blob = await downloadFile(downloadUrl, onProgress);
            
            if (onProgress) onProgress('下载完成，正在保存...', 80, 0, blob.size);
            var base64 = await blobToBase64(blob, function(progress) {
                if (onProgress) onProgress('正在处理文件 (' + progress + '%)...', 80 + Math.round(progress * 0.1), 0, blob.size);
            });
            
            if (onProgress) onProgress('正在保存到本地...', 90, 0, blob.size);
            var saveAttempts = [
                { dir: 'EXTERNAL', path: 'Download/' + filename, name: 'Download 目录' },
                { dir: 'CACHE', path: 'downloads/' + filename, name: '缓存目录' },
                { dir: 'DATA', path: 'downloads/' + filename, name: '数据目录' }
            ];
            var fileUri = null, savedDir = null;
            for (var i = 0; i < saveAttempts.length; i++) {
                try {
                    fileUri = await saveToFilesystem(saveAttempts[i].path, base64, saveAttempts[i].dir);
                    savedDir = saveAttempts[i].name;
                    break;
                } catch (e) {
                    if (i === saveAttempts.length - 1) throw new Error('无法保存文件: ' + e.message);
                }
            }
            if (!fileUri) throw new Error('文件保存失败');
            return { fileUri: fileUri, savedDir: savedDir, blob: blob };
        },

        _installApk: async function(fileUri, savedDir, filename, blob, onProgress) {
            if (onProgress) onProgress('准备安装...', 95, 0, blob.size);
            var installed = false;
            var ApkInstaller = window.Capacitor.Plugins && window.Capacitor.Plugins.ApkInstaller;
            if (ApkInstaller) {
                try {
                    if (onProgress) onProgress('打开安装程序...', 98, 0, blob.size);
                    await ApkInstaller.install({ filePath: fileUri });
                    installed = true;
                } catch (e) {
                    console.error('[APK安装] ApkInstaller 失败:', e);
                }
            }
            if (!installed) {
                alert('无法自动打开安装器\n\n文件已下载到: ' + savedDir + '\n文件: ' + filename + '\n\n请手动到文件管理器安装');
            }
        },

        downloadApk: async function(url, onProgress, onComplete, onError) {
            if (!window.Capacitor || !window.Capacitor.Plugins) {
                if (onError) onError(new Error('非 Capacitor 环境'));
                return;
            }
            var Filesystem = window.Capacitor.Plugins.Filesystem;
            if (!Filesystem) {
                if (onError) onError(new Error('Filesystem 插件未加载'));
                return;
            }
            var filename = url.split('/').pop();
            try {
                var downloadUrl = await this._selectFastestMirror(url, onProgress);
                var result = await this._downloadAndSave(downloadUrl, filename, onProgress);
                await this._installApk(result.fileUri, result.savedDir, filename, result.blob, onProgress);
                if (onProgress) onProgress('完成', 100, 0, result.blob.size);
                if (onComplete) onComplete();
            } catch (error) {
                console.error('[APK下载] 失败:', error);
                if (onError) onError(error);
            }
        },

        downloadApkWithUI: function(downloadUrl) {
            showApkDownloadProgress('准备下载...', 0, 0, 0);
            this.downloadApk(downloadUrl,
                function(message, progress, speed, downloaded) {
                    updateApkDownloadProgress(message, progress, speed, downloaded);
                },
                function() {
                    closeApkDownloadProgress();
                },
                function(error) {
                    closeApkDownloadProgress();
                    alert('下载失败: ' + (error && error.message ? error.message : '未知错误'));
                }
            );
        }
    };

    // ==================== 开发版 APK（GitHub 直链 + 镜像，跳过正式站 CF 镜像） ====================
    function _devDownloadSources(url, mirrors) {
        var list = [];
        function add(u) { if (u && list.indexOf(u) === -1) list.push(u); }
        add(url);
        (mirrors || []).forEach(function(m) {
            var mm = String(m || '');
            if (!mm) return;
            if (!/\/$/.test(mm)) mm += '/';
            add(mm + url);
        });
        return list;
    }

    async function _devRankSources(sources) {
        var CapacitorHttp = getCapacitorHttp();
        if (!CapacitorHttp || sources.length <= 1) return sources.slice();
        var results = await Promise.all(sources.map(function(u, i) {
            var st = Date.now();
            return new Promise(function(resolve) {
                var timer = setTimeout(function() { resolve({ i: i, ok: false, ms: Infinity }); }, 5000);
                CapacitorHttp.get({ url: u, headers: { 'Range': 'bytes=0-102399' }, connectTimeout: 5000, readTimeout: 5000 })
                    .then(function(resp) { clearTimeout(timer); resolve({ i: i, ok: !!resp && (resp.status === 200 || resp.status === 206), ms: Date.now() - st }); })
                    .catch(function() { clearTimeout(timer); resolve({ i: i, ok: false, ms: Infinity }); });
            });
        }));
        var ok = results.filter(function(r) { return r.ok; }).sort(function(a, b) { return a.ms - b.ms; });
        var okSet = {};
        ok.forEach(function(r) { okSet[r.i] = true; });
        var ranked = ok.map(function(r) { return sources[r.i]; });
        sources.forEach(function(u, i) { if (!okSet[i]) ranked.push(u); });
        return ranked;
    }

    async function _devSha256Hex(blob) {
        var bytes;
        try {
            bytes = new Uint8Array(await blob.arrayBuffer());
        } catch (e) { return ''; }
        try {
            if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function') {
                var buf = await window.crypto.subtle.digest('SHA-256', bytes);
                var arr = new Uint8Array(buf), hex = '';
                for (var i = 0; i < arr.length; i++) { var h = arr[i].toString(16); hex += h.length === 1 ? '0' + h : h; }
                return hex;
            }
        } catch (e) {}
        try {
            if (window.CXHotUpdate && window.CXHotUpdate._internal && typeof window.CXHotUpdate._internal.sha256Hex === 'function') {
                return await window.CXHotUpdate._internal.sha256Hex(bytes);
            }
            if (window.CXHotUpdate && window.CXHotUpdate._internal && typeof window.CXHotUpdate._internal.sha256Pure === 'function') {
                return window.CXHotUpdate._internal.sha256Pure(bytes);
            }
        } catch (e) {}
        return '';
    }

    // 返回键、遮罩、取消按钮都由宿主对话框统一关闭。只允许取消到交给系统安装器之前。
    function openDevApkProgress() {
        var controller, cancelWait, cancelled = false, finished = false;
        var stop = new Promise(function(resolve) { cancelWait = resolve; });
        var dialog = window.BK.openDialog({
            id: 'devApkProgress',
            html: '<div class="bk-dialog" role="dialog" aria-label="下载开发版安装包" style="padding:20px;box-sizing:border-box;max-height:85vh;overflow-y:auto;text-align:center;">' +
                '<strong>下载开发版安装包</strong><p role="status">正在选择下载线路...</p>' +
                '<progress max="100" value="5" style="width:100%"></progress><div data-info></div>' +
                '<button type="button" style="margin-top:12px;min-height:44px;width:100%;color:inherit;background:transparent;border:1px solid currentColor;border-radius:8px;">取消下载</button></div>',
            onClose: function() {
                if (finished) return;
                cancelled = true;
                cancelWait();
                if (controller) controller.abort();
            }
        });
        if (!dialog) throw new Error('已有开发版安装包正在下载');
        dialog.mask.querySelector('button').addEventListener('click', function(e) {
            e.stopPropagation();
            if (!cancelled && !finished) dialog.close();
        });
        function checkCancelled() { if (cancelled) throw new Error('已取消下载'); }
        return {
            checkCancelled: checkCancelled,
            isCancelled: function() { return cancelled; },
            newRequest: function() {
                controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                return { controller: controller };
            },
            // 原生测速等接口不支持中断，取消后忽略迟到的结果。
            wait: async function(task) {
                var value = await Promise.race([task, stop]);
                checkCancelled();
                return value;
            },
            update: function(message, pct, speed, bytes) {
                if (cancelled || finished) return;
                dialog.mask.querySelector('p').textContent = message;
                dialog.mask.querySelector('progress').value = pct;
                dialog.mask.querySelector('[data-info]').textContent = pct + '%' +
                    (bytes ? ' · ' + (bytes / 1048576).toFixed(2) + ' MB' : '') +
                    (speed ? ' · ' + Math.round(speed) + ' KB/s' : '');
            },
            finish: function() {
                if (cancelled || finished) return;
                finished = true;
                dialog.close();
            }
        };
    }

    AppUpdate.downloadDevApk = async function(meta, opts) {
        opts = opts || {};
        if (!meta || !opts.url) { alert('开发版安装包地址无效'); return { status: 'error', error: '开发版安装包地址无效' }; }
        var mirrors = opts.mirrors || ((window.BK_SERVERS && window.BK_SERVERS.githubMirrors) || (window.CX_SERVERS && window.CX_SERVERS.githubMirrors) || []);
        if (!window.Capacitor || !window.Capacitor.Plugins) {
            var link = document.createElement('a');
            link.href = opts.url;
            link.download = meta.file || opts.url.split('/').pop();
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            setTimeout(function() { document.body.removeChild(link); }, 100);
            return { status: 'done' };
        }
        var Filesystem = window.Capacitor.Plugins.Filesystem;
        if (!Filesystem) { alert('Filesystem 插件未加载'); return { status: 'error', error: 'Filesystem 插件未加载' }; }
        var filename = meta.file || opts.url.split('/').pop();
        if (typeof filename !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.apk$/i.test(filename) ||
            !Number.isSafeInteger(meta.size) || meta.size <= 0 || typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(meta.sha256)) {
            alert('开发版安装包信息无效');
            return { status: 'error', error: '开发版安装包信息无效' };
        }
        var expectedSize = meta.size, expectedHash = meta.sha256.toLowerCase();
        var saveAttempts = [
            { dir: 'EXTERNAL', path: 'Download/' + filename, name: 'Download 目录' },
            { dir: 'CACHE', path: 'downloads/' + filename, name: '缓存目录' },
            { dir: 'DATA', path: 'downloads/' + filename, name: '数据目录' }
        ];
        var progress;
        try {
            progress = openDevApkProgress();
            var sources = await progress.wait(_devRankSources(_devDownloadSources(opts.url, mirrors)));
            var blob = null, lastErr = null;
            for (var i = 0; i < sources.length; i++) {
                try {
                    progress.checkCancelled();
                    progress.update(i > 0 ? ('线路下载或校验失败，切换线路（' + (i + 1) + '/' + sources.length + '）...') : '正在下载开发版安装包...', 10, 0, 0);
                    var candBlob = await progress.wait(downloadFile(sources[i], progress.update, progress.newRequest()));
                    if (!candBlob) throw new Error('下载结果为空');
                    if (candBlob.size !== expectedSize) throw new Error('APK 大小不匹配: 已下载 ' + candBlob.size + ' 字节, 期望 ' + expectedSize + ' 字节');
                    var candSha = await progress.wait(_devSha256Hex(candBlob));
                    if (candSha !== expectedHash) throw new Error('APK 校验失败（sha256 不匹配）');
                    blob = candBlob;
                    lastErr = null;
                    break;
                } catch (e) {
                    progress.checkCancelled();
                    lastErr = e;
                    blob = null;
                    console.warn('[开发版APK下载] 线路失败:', sources[i], e && e.message ? e.message : e);
                }
            }
            if (!blob) throw (lastErr || new Error('所有下载线路都失败'));
            progress.update('下载完成，正在保存...', 80, 0, blob.size);
            var base64 = await progress.wait(blobToBase64(blob, function(pct) {
                progress.update('正在处理文件 (' + pct + '%)...', 80 + Math.round(pct * 0.1), 0, blob.size);
            }));
            progress.update('正在保存到本地...', 90, 0, blob.size);
            var fileUri = null, savedDir = null;
            for (var s = 0; s < saveAttempts.length; s++) {
                try {
                    progress.checkCancelled();
                    fileUri = await saveToFilesystem(saveAttempts[s].path, base64, saveAttempts[s].dir, progress.checkCancelled);
                    savedDir = saveAttempts[s].name;
                    break;
                } catch (e) {
                    progress.checkCancelled();
                    if (s === saveAttempts.length - 1) throw new Error('无法保存文件: ' + e.message);
                }
            }
            progress.checkCancelled();
            if (!fileUri) throw new Error('文件保存失败');
            progress.finish();
            await this._installApk(fileUri, savedDir, filename, blob);
            return { status: 'done' };
        } catch (error) {
            if (progress && progress.isCancelled()) return { status: 'cancelled' };
            console.error('[开发版APK下载] 失败:', error);
            var message = error && error.message ? error.message : '未知错误';
            alert('开发版安装包下载失败\n\n' + message);
            return { status: 'error', error: message };
        } finally {
            if (progress) progress.finish();
        }
    };
