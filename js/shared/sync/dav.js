/* 四端共用的私人 WebDAV 传输层。只处理相对路径，不读取书库配置。 */
(function (win) {
    'use strict';

    function segments(path) {
        return String(path || '').split('/').filter(Boolean).map(function (part) {
            if (part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part)) throw new Error('同步目录不合法');
            return encodeURIComponent(part);
        });
    }

    function validate(config, path) {
        if (!config || config.preset || !config.url) throw new Error('请选择私人 WebDAV 服务器');
        if (config.unreadable) throw new Error('密码无法读取，请重新添加服务器');
        var url;
        try { url = new URL(config.url); } catch (_) { throw new Error('请填写完整的 WebDAV 地址'); }
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname))) {
            throw new Error('请使用 HTTPS WebDAV 地址，以保护密码和同步数据');
        }
        if (url.username || url.password || url.search || url.hash) throw new Error('地址中不能含账号、密码、参数或锚点');
        return url.href.replace(/\/+$/, '') + '/' + segments(path).join('/');
    }

    function toBase64(bytes) {
        var chunks = [];
        for (var i = 0; i < bytes.length; i += 8192) {
            chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
        }
        return win.btoa(chunks.join(''));
    }

    function statusError(status) {
        var reason = status === 412 ? '其他设备已更新，请重试' :
            status === 401 || status === 403 ? '请检查账号和目录权限' : '请求失败';
        var error = new Error('WebDAV ' + reason + '（HTTP ' + status + '）');
        error.status = status;
        return error;
    }

    function androidHttp() {
        var cap = win.Capacitor;
        return cap && cap.getPlatform && cap.getPlatform() === 'android' && cap.Plugins && cap.Plugins.CapacitorHttp;
    }

    // Capacitor 6 在 Android 8 以下不写 file 请求体；这些旧设备统一用 WebView fetch。
    async function request(config, path, method, body, mime, conditions) {
        var url = validate(config, path);
        var headers = {};
        if (config.authType === 'token') headers.Authorization = 'Bearer ' + config.password;
        else if (config.username || config.password) {
            headers.Authorization = 'Basic ' + toBase64(new TextEncoder().encode((config.username || '') + ':' + (config.password || '')));
        }
        if (mime) headers['Content-Type'] = mime;
        if (method === 'PUT') {
            if (conditions && conditions['If-None-Match'] === '*') headers['If-None-Match'] = '*';
            else if (conditions && /^"[^"\r\n]*"$/.test(conditions['If-Match'])) headers['If-Match'] = conditions['If-Match'];
            else throw new Error('未取得强 ETag，已停止覆盖。跨域服务器需公开 ETag 响应头');
        }
        if (method === 'MKCOL' || method === 'HEAD') url += '/';
        var binary = /\.zip$/i.test(path);
        var native = androidHttp();
        var version = /Android (\d+)/i.exec(win.navigator && win.navigator.userAgent);
        var timeout = 60000;
        // 原生插件通过 HttpURLConnection 发送 GET/PUT；它不支持 WebDAV 自定义方法 MKCOL。
        if (native && method !== 'MKCOL' && (!binary || (version && Number(version[1]) >= 8))) {
            var opts = { method: method, url: url, headers: headers, disableRedirects: true,
                connectTimeout: 15000, readTimeout: timeout, responseType: binary && method === 'GET' ? 'arraybuffer' : 'text' };
            if (body !== undefined) {
                if (binary) { opts.dataType = 'file'; opts.data = toBase64(new Uint8Array(body)); }
                else opts.data = body;
            }
            var res = await native.request(opts);
            if (![200, 201, 204].includes(res.status)) throw statusError(res.status);
            var tag = Object.keys(res.headers || {}).find(function (key) { return key.toLowerCase() === 'etag'; });
            var info = { etag: tag ? res.headers[tag] : null };
            if (method === 'GET') {
                if (binary) info.arrayBuffer = Uint8Array.from(win.atob(res.data), function (c) { return c.charCodeAt(0); }).buffer;
                // Capacitor 遇到 application/json 时会先解码为对象。
                else info.text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            }
            return info;
        }
        var ctl = new AbortController();
        var timer = setTimeout(function () { ctl.abort(); }, timeout);
        try {
            var response = await win.fetch(url, { method: method, body: body, headers: headers, cache: 'no-store',
                redirect: 'error', credentials: 'omit', signal: ctl.signal });
            if (method === 'MKCOL' && response.status === 405) return;
            if (![200, 201, 204].includes(response.status)) throw statusError(response.status);
            var result = { etag: response.headers.get('ETag') };
            if (method === 'GET') {
                if (binary) result.arrayBuffer = await response.arrayBuffer();
                else result.text = await response.text();
            }
            return result;
        } catch (err) {
            if (err.status) throw err;
            if (ctl.signal.aborted) throw new Error('WebDAV 请求超时，请重试');
            throw new Error('无法访问 WebDAV，请检查网络、地址、重定向和跨域（CORS）设置');
        } finally { clearTimeout(timer); }
    }

    async function ensureRemotePath(config, path) {
        validate(config, path);
        if (androidHttp()) {
            // 已建好的目录不需要服务器另行开启跨域 MKCOL。
            try { await request(config, path, 'HEAD'); return; } catch (err) {
                if (err.status === 401) throw err;
            }
        }
        var parts = path.split('/').filter(Boolean);
        for (var i = 1; i <= parts.length; i++) {
            try { await request(config, parts.slice(0, i).join('/'), 'MKCOL'); }
            catch (err) {
                if (androidHttp() && !err.status) throw new Error('请先在 WebDAV 手动创建目录 ' + path + '，或开放跨域 MKCOL');
                throw err;
            }
        }
    }

    var dav = {
        validate: validate,
        ensureRemotePath: ensureRemotePath,
        downloadFile: function (config, entry) { return request(config, entry.remotePath, 'GET'); },
        uploadFile: function (config, path, data, mime, onProgress, conditions) {
            return request(config, path, 'PUT', data, mime, conditions);
        }
    };
    if (win.CX && win.CX.syncConfig) win.CX.sync.dav = dav;
    else win.STMNSyncDav = dav;
})(window);
