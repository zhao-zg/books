/* 共享同步中心。入口脚本仅注册 API，打开相应功能后才加载网络/扫码模块。 */
(function (win, doc) {
    'use strict';
    var cx = win.CX;
    var app = cx.syncConfig;
    var host = cx.sync = cx.sync || {};
    var base = new URL('js/shared/sync/', doc.baseURI);
    var resources = Object.create(null);
    var dirty = false;
    var syncing = false;
    var lastMessage = '';
    var savedKey = 'stmn_sync_' + app.appId + '_server';

    function load(file) {
        if (resources[file]) return resources[file];
        resources[file] = new Promise(function (resolve, reject) {
            var css = file.endsWith('.css');
            var node = doc.createElement(css ? 'link' : 'script');
            if (css) { node.rel = 'stylesheet'; node.href = new URL(file, base).href; }
            else { node.async = false; node.src = new URL(file, base).href; }
            node.onload = resolve;
            node.onerror = function () {
                delete resources[file];
                node.remove();
                reject(new Error('无法加载同步组件，请联网更新后重试：' + file));
            };
            doc.head.appendChild(node);
        });
        return resources[file];
    }

    // 全屏页主动返回时，三个 CX 宿主均用 pop 消耗 history 记录。
    host.backStack = {
        push: function (fn) { cx.backStack.push(fn); },
        discard: function () { cx.backStack.pop(); }
    };
    host.openDialog = function (opts) {
        opts.className = (opts.className || '') + ' stmn-sync-mask stmn-sync-confirm';
        return cx.openDialog(opts);
    };

    function update() {
        var panel = doc.getElementById('stmn-sync-dialog');
        if (!panel) return;
        panel.querySelector('[role=status]').textContent = syncing ? '正在同步，请稍候…' : lastMessage;
        panel.querySelector('[data-sync=refresh]').hidden = !dirty;
        panel.querySelectorAll('input, [data-sync=lan], [type=submit], [data-sync=forget], [data-sync=refresh]').forEach(function (node) {
            node.disabled = syncing;
        });
    }

    host.onChange = function () {
        dirty = true;
        lastMessage = '本机数据已更新，刷新后查看。';
        update();
    };

    async function runDav(form) {
        if (syncing) return;
        var config = { url: form.elements.server.value.trim(), username: form.elements.user.value.trim(),
            password: form.elements.password.value };
        syncing = true;
        update();
        try {
            await Promise.all([load('dav.js'), load('records.js')]);
            var result = await host.syncDav(config);
            if (result.empty) { lastMessage = '本机暂无同步记录，服务器未找到同步文件，请确认目录已创建。'; return; }
            lastMessage = result.changed ? '同步完成，本机有更新，请刷新后查看。' :
                result.pushed ? '同步完成，已更新服务器。' : '同步完成，两端数据一致。';
            try {
                win.localStorage.setItem(savedKey, JSON.stringify({ url: config.url, username: config.username }));
                form.querySelector('[data-sync=forget]').hidden = false;
            } catch (_) { lastMessage += ' 地址未保存。'; }
        } catch (err) { lastMessage = '同步失败：' + err.message; }
        finally { syncing = false; update(); }
    }

    host.show = async function () {
        try { await load('sync.css'); }
        catch (err) { lastMessage = err.message; }
        var dlg = cx.openDialog({
            id: 'stmn-sync-dialog', className: 'stmn-sync-mask cx-dialog-mask',
            html: '<section class="stmn-sync" role="dialog" aria-modal="true" aria-label="数据与同步">' +
                '<header><strong>数据与同步</strong><button data-sync="close" aria-label="关闭">×</button></header>' +
                '<p data-sync="description"></p><button data-sync="lan">局域网直连</button>' +
                '<p>两台设备打开同一应用，通过扫码或粘贴连接码互传。仅与信任的设备配对。</p>' +
                '<form><strong>私人 WebDAV</strong><p>输入已有目录地址。手动合并两端数据，已同步记录的删除也会传递。密码不在应用内保存。</p>' +
                '<label>服务器目录<input name="server" type="url" placeholder="https://…/dav/" required autocomplete="off"></label>' +
                '<label>用户名<input name="user" autocomplete="username" autocapitalize="none"></label>' +
                '<label>密码<input name="password" type="password" autocomplete="current-password"></label>' +
                '<button type="submit">立即同步</button><button type="button" data-sync="forget" hidden>忘记地址</button></form>' +
                '<p role="status" aria-live="polite"></p><button data-sync="refresh" hidden>刷新应用</button></section>'
        });
        if (!dlg) return;
        var mask = dlg.mask;
        var form = mask.querySelector('form');
        function button(name) { return mask.querySelector('[data-sync=' + name + ']'); }
        mask.addEventListener('click', function (e) { e.stopPropagation(); });
        button('description').textContent = app.label + ' · ' + app.description;
        button('close').onclick = dlg.close;
        button('refresh').onclick = function () { win.location.reload(); };
        try {
            var state = JSON.parse(win.localStorage.getItem(savedKey));
            if (state && state.url) {
                form.elements.server.value = state.url;
                form.elements.user.value = state.username || '';
                button('forget').hidden = false;
            }
        } catch (_) { /* 无可用地址，允许本次手动填写 */ }
        button('forget').onclick = function () {
            try { win.localStorage.removeItem(savedKey); }
            catch (err) { lastMessage = '无法清除本机地址：' + err.message; update(); return; }
            form.reset();
            button('forget').hidden = true;
            lastMessage = '已忘记地址，服务器数据未删除。';
            update();
        };
        form.onsubmit = function (e) { e.preventDefault(); runDav(form); };
        button('lan').onclick = async function () {
            var btn = button('lan');
            btn.disabled = true;
            try {
                await Promise.all(['records.js', 'css-lan-sync.css', 'qrcode.min.js', 'lz-string.min.js', 'jsqr.min.js',
                    'lan-sync-webrtc.js', 'lan-sync-webrtc-ui.js', 'lan-sync-panel.js'].map(load));
                if (mask.isConnected && !syncing) host.LanSyncPanel.show();
            } catch (err) { lastMessage = err.message; }
            finally { update(); }
        };
        update();
    };
})(window, document);
