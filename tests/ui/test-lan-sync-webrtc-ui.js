'use strict';
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true
});
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;
global.requestAnimationFrame = (cb) => setTimeout(cb, 16);
global.cancelAnimationFrame = (id) => clearTimeout(id);

// WebRTC 只依赖随包的 qrcode，不加载 Android HTTP 的 LanSyncQR。
win.qrcode = require('../../src/static/vendor/qrcode.min.js');

function loadModule() {
    var srcPath = join(__dirname, '..', '..', 'src', 'static', 'js', 'sync', 'lan-sync-webrtc-ui.js');
    var code = readFileSync(srcPath, 'utf-8');
    vm.runInThisContext(code, { filename: srcPath, displayErrors: true });
}

describe('lan-sync-webrtc-ui.js', () => {
    beforeEach(() => { loadModule(); });

    test('模块正确挂载到 win.BK.LanSyncWebRTCUI', () => {
        assert.ok(win.BK.LanSyncWebRTCUI, 'LanSyncWebRTCUI 应存在');
        assert.strictEqual(typeof win.BK.LanSyncWebRTCUI.scanQR, 'function');
        assert.strictEqual(typeof win.BK.LanSyncWebRTCUI.renderSignalQr, 'function');
        assert.strictEqual(typeof win.BK.LanSyncWebRTCUI.stopScan, 'function');
    });

    test('renderSignalQr 生成二维码 HTML + 复制按钮', () => {
        var html = win.BK.LanSyncWebRTCUI.renderSignalQr('bk-wrtc-v1:abc', '扫描二维码');
        assert.ok(html.indexOf('lan-sync-wrtc-qr') > -1, '应含二维码容器');
        assert.ok(html.includes('<svg'));
        assert.ok(html.indexOf('复制信令文本') > -1, '应含复制按钮');
        assert.ok(html.indexOf('bk-wrtc-v1:abc') > -1, '应含信令文本（用于复制）');
    });

    test('renderSignalQr 对特殊字符转义', () => {
        var html = win.BK.LanSyncWebRTCUI.renderSignalQr('bk-wrtc-v1:a"b<c>d&e', '测试');
        assert.ok(html.indexOf('&quot;') > -1, '引号应转义');
        assert.ok(html.indexOf('&lt;') > -1, '< 应转义');
        assert.ok(html.indexOf('&gt;') > -1, '> 应转义');
        assert.ok(html.indexOf('&amp;') > -1, '& 应转义');
    });

    test('二维码超长或依赖缺失时仍保留可复制文本', () => {
        const text = 'bk-wrtc-v1:' + 'a'.repeat(4000);
        const html = win.BK.LanSyncWebRTCUI.renderSignalQr(text, '请连接');
        assert.ok(html.includes('复制信令文本'));
        assert.ok(html.includes(text));
    });

    test('约 770 字符的浏览器信令在窄屏仍能为每个模块保留 3 像素', () => {
        const text = 'bk-wrtc-v1:b64:' + 'a'.repeat(756);
        const html = win.BK.LanSyncWebRTCUI.renderSignalQr(text, '请连接');
        const width = Number(html.match(/viewBox="0 0 (\d+)/)[1]);
        assert.ok(340 - 32 >= 3 * (width / 4), '340px 布局应减少二维码模块数（含四边留白）');
    });

    test('权限弹窗迟到的摄像头流应立即释放，不再打开预览', async () => {
        let finish, stopped = 0;
        const events = [];
        win.BK.openDialog = opts => {
            const mask = document.createElement('div');
            mask.innerHTML = opts.html;
            return { mask, close: opts.onClose };
        };
        win.navigator.mediaDevices = { getUserMedia: () => new Promise(resolve => { finish = resolve; }) };
        win.jsQR = () => null;
        try {
            const pending = win.BK.LanSyncWebRTCUI.scanQR(() => {}, err => events.push(err.message));
            await win.BK.LanSyncWebRTCUI.stopScan();
            finish({ getTracks: () => [{ stop: () => stopped++ }] });
            await pending;
            assert.deepEqual(events, ['已取消扫码']);
            assert.equal(stopped, 1);
        } finally {
            delete win.BK.openDialog;
            delete win.navigator.mediaDevices;
            delete win.jsQR;
        }
    });

    test('scanQR 在无 getUserMedia 时返回错误', async () => {
        // jsdom 无 mediaDevices
        // 契约（2026-09 重构后）：传 onError 时错误经 onError 通知且 resolve，
        // 避免调用方 onError + .catch 双重处理；不传 onError 时保持 reject
        var errs = [];
        var ret = await win.BK.LanSyncWebRTCUI.scanQR(() => {}, function (e) { errs.push(e); });
        assert.strictEqual(errs.length, 1, 'onError 应被调用且仅一次');
        assert.match(errs[0].message, /不支持摄像头/);
        assert.ok(ret && typeof ret.stop === 'function', '应返回含 stop 的对象');
        // 未提供 onError 时仍应 reject（向后兼容）
        await assert.rejects(
            () => win.BK.LanSyncWebRTCUI.scanQR(() => {}, undefined),
            /不支持摄像头/
        );
    });

    test('scanQR 在无 jsQR 时返回错误', async () => {
        // 模拟有 getUserMedia 但无 jsQR
        const origNav = Object.getOwnPropertyDescriptor(win, 'navigator');
        Object.defineProperty(win, 'navigator', {
            value: { mediaDevices: { getUserMedia: () => Promise.resolve({}) } },
            configurable: true, writable: true
        });
        try {
            var errs = [];
            await win.BK.LanSyncWebRTCUI.scanQR(() => {}, function (e) { errs.push(e); });
            assert.strictEqual(errs.length, 1, 'onError 应被调用且仅一次');
            assert.match(errs[0].message, /扫码库未加载/);
            // 未提供 onError 时仍应 reject
            await assert.rejects(
                () => win.BK.LanSyncWebRTCUI.scanQR(() => {}, undefined),
                /扫码库未加载/
            );
        } finally {
            if (origNav) Object.defineProperty(win, 'navigator', origNav);
            else delete win.navigator;
        }
    });

    test('stopScan 安全调用', () => {
        assert.doesNotThrow(() => win.BK.LanSyncWebRTCUI.stopScan());
    });
});
