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

// 加载 LZString（UMD 在 Node 下走 module.exports 分支，require 后挂到 window）
global.window.LZString = require(join(__dirname, '..', '..', 'src', 'static', 'vendor', 'lz-string.min.js'));

function loadModule() {
    var srcPath = join(__dirname, '..', '..', 'src', 'static', 'js', 'sync', 'lan-sync-webrtc.js');
    var code = readFileSync(srcPath, 'utf-8');
    vm.runInThisContext(code, { filename: srcPath, displayErrors: true });
}

describe('lan-sync-webrtc.js', () => {
    beforeEach(() => { loadModule(); });

    test('模块正确挂载到 win.BK.LanSyncWebRTC', () => {
        assert.ok(win.BK.LanSyncWebRTC, 'LanSyncWebRTC 应存在');
        assert.strictEqual(typeof win.BK.LanSyncWebRTC.encodeSignal, 'function');
        assert.strictEqual(typeof win.BK.LanSyncWebRTC.decodeSignal, 'function');
        assert.strictEqual(typeof win.BK.LanSyncWebRTC.createOffer, 'function');
        assert.strictEqual(typeof win.BK.LanSyncWebRTC.acceptOffer, 'function');
        assert.strictEqual(typeof win.BK.LanSyncWebRTC.acceptAnswer, 'function');
    });

    test('encodeSignal / decodeSignal 往返一致（offer）', () => {
        var sdp = 'v=0\r\no=- 1234 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' +
            'a=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' +
            'c=IN IP4 0.0.0.0\r\na=mid:0\r\na=sendrecv\r\na=ice-ufrag:abcd\r\na=ice-pwd:efghijkl\r\n' +
            'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF\r\na=setup:actpass\r\na=sctp-port:5000\r\n';
        var text = win.BK.LanSyncWebRTC.encodeSignal({ type: 'offer', sdp: sdp });
        assert.ok(text.indexOf('bk-wrtc-v1:') === 0, '应以 bk-wrtc-v1: 开头');

        var decoded = win.BK.LanSyncWebRTC.decodeSignal(text);
        assert.ok(decoded, '应解码成功');
        assert.strictEqual(decoded.type, 'offer');
        assert.strictEqual(decoded.sdp, sdp, 'SDP 往返一致');
    });

    test('encodeSignal / decodeSignal 支持 answer', () => {
        var sdp = 'v=0\r\no=- 5678 2 IN IP4 192.168.1.10\r\ns=-\r\nt=0 0\r\n' +
            'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 192.168.1.10\r\n' +
            'a=mid:0\r\na=recvonly\r\na=ice-ufrag:xyz\r\na=ice-pwd:qwerty\r\n';
        var text = win.BK.LanSyncWebRTC.encodeSignal({ type: 'answer', sdp: sdp });
        var decoded = win.BK.LanSyncWebRTC.decodeSignal(text);
        assert.strictEqual(decoded.type, 'answer');
        assert.strictEqual(decoded.sdp, sdp);
    });

    test('decodeSignal 拒绝无效输入', () => {
        assert.strictEqual(win.BK.LanSyncWebRTC.decodeSignal(''), null);
        assert.strictEqual(win.BK.LanSyncWebRTC.decodeSignal('garbage'), null);
        assert.strictEqual(win.BK.LanSyncWebRTC.decodeSignal('bk-wrtc-v1:!!invalid!!'), null);
        // 非 offer/answer 类型
        var text = win.BK.LanSyncWebRTC.encodeSignal({ type: 'foo', sdp: 'x' });
        // encodeSignal 仍会编码（不校验），decode 应拒绝
        assert.strictEqual(win.BK.LanSyncWebRTC.decodeSignal(text), null);
    });

    test('SDP 压缩后长度明显缩短（适合二维码）', () => {
        var sdp = 'v=0\r\no=- 1234 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' +
            'a=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' +
            'c=IN IP4 0.0.0.0\r\na=mid:0\r\na=sendrecv\r\na=ice-ufrag:abcd\r\na=ice-pwd:efghijkl\r\n' +
            'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF\r\na=setup:actpass\r\na=sctp-port:5000\r\n';
        var text = win.BK.LanSyncWebRTC.encodeSignal({ type: 'offer', sdp: sdp });
        var bodyLen = text.length - 'bk-wrtc-v1:'.length;
        assert.ok(bodyLen < sdp.length, '压缩后应比原始 SDP 短（实际 ' + bodyLen + ' vs ' + sdp.length + '）');
    });

    test('isSupported 在无 RTCPeerConnection 时返回 false', () => {
        // jsdom 默认无 RTCPeerConnection
        assert.strictEqual(win.BK.LanSyncWebRTC.isSupported(), false);
    });

    test('isSupported 在 mock RTCPeerConnection 存在时返回 true', () => {
        win.RTCPeerConnection = function () {};
        win.RTCSessionDescription = function () {};
        win.RTCDataChannel = function () {};
        assert.strictEqual(win.BK.LanSyncWebRTC.isSupported(), true);
        // 清理 mock
        delete win.RTCPeerConnection;
        delete win.RTCSessionDescription;
        delete win.RTCDataChannel;
    });

    test('close 在无连接时安全调用', () => {
        assert.doesNotThrow(() => win.BK.LanSyncWebRTC.close());
    });

    // ── 局域网同步实际可用性修复的回归测试 ───────────────────────────

    function makeFakeDC() {
        return {
            readyState: 'open',
            binaryType: 'blob',
            bufferedAmount: 0,
            close: function () {},
            send: function () {},
            onopen: null, onclose: null, onerror: null, onmessage: null
        };
    }
    function FakePC(dc) {
        var self = this;
        this.iceGatheringState = 'complete';
        this.localDescription = null;
        this.createDataChannel = function () { return dc; };
        this.createOffer = function () { return Promise.resolve({ type: 'offer', sdp: 'v=0' }); };
        this.setLocalDescription = function (desc) { self.localDescription = desc; return Promise.resolve(); };
        this.setRemoteDescription = function () { return Promise.resolve(); };
        this.addEventListener = function () {};
        this.removeEventListener = function () {};
        this.close = function () {};
    }
    function installFakeRTC(dc) {
        win.RTCPeerConnection = function () { return new FakePC(dc); };
        win.RTCSessionDescription = function () {};
        win.RTCDataChannel = function () {};
    }
    function uninstallFakeRTC() {
        delete win.RTCPeerConnection;
        delete win.RTCSessionDescription;
        delete win.RTCDataChannel;
    }

    test('createOffer 将 DataChannel binaryType 置为 arraybuffer', async () => {
        var dc = makeFakeDC();
        installFakeRTC(dc);
        try {
            await win.BK.LanSyncWebRTC.createOffer({});
            assert.strictEqual(dc.binaryType, 'arraybuffer', '二进制帧必须按 ArrayBuffer 同步接收');
        } finally {
            win.BK.LanSyncWebRTC.close();
            uninstallFakeRTC();
        }
    });

    test('接收二进制分片按顺序拼接，超长尾块不会越界', async () => {
        var dc = makeFakeDC();
        installFakeRTC(dc);
        var received = null;
        try {
            await win.BK.LanSyncWebRTC.createOffer({ onFile: function (buf) { received = buf; } });
            dc.onmessage({ data: JSON.stringify({ type: 'file-start', name: 'sync.zip', size: 4 }) });
            dc.onmessage({ data: new Uint8Array([1, 2]).buffer });
            dc.onmessage({ data: new Uint8Array([3, 4, 9, 9]).buffer });
            assert.ok(received, '应触发文件完成回调');
            assert.deepStrictEqual(Array.from(new Uint8Array(received)), [1, 2, 3, 4]);
        } finally {
            win.BK.LanSyncWebRTC.close();
            uninstallFakeRTC();
        }
    });

    test('push 分片发送（≤32KB）并等待发送缓冲回落（背压）', async () => {
        var dc = makeFakeDC();
        installFakeRTC(dc);
        var bytes = new Uint8Array(100 * 1024);
        for (var i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
        var control = [];
        var binary = [];
        dc.send = function (data) {
            if (typeof data === 'string') { control.push(data); return; }
            binary.push(data);
            dc.bufferedAmount = 600 * 1024; // 超过高水位：必须等待回落
            setTimeout(function () { dc.bufferedAmount = 0; }, 3);
        };
        try {
            await win.BK.LanSyncWebRTC.createOffer({});
            win.BK.SyncCore = { generateZipBytes: function () { return Promise.resolve(bytes); } };
            var result = await win.BK.LanSyncWebRTC.push([], { mode: 'data' });
            assert.strictEqual(result.sent, bytes.length);
            assert.ok(control.some(function (c) { return JSON.parse(c).type === 'file-start'; }),
                '应先发 file-start 控制消息');
            var total = 0;
            var merged = new Uint8Array(bytes.length);
            binary.forEach(function (b) {
                assert.ok(b.byteLength <= 32 * 1024, '单片不超过 32KB');
                merged.set(b, total);
                total += b.byteLength;
            });
            assert.strictEqual(total, bytes.length, '分片总和应等于原数据长度');
            assert.deepStrictEqual(Array.from(merged.slice(0, 4)), [0, 1, 2, 3]);
        } finally {
            win.BK.LanSyncWebRTC.close();
            uninstallFakeRTC();
            delete win.BK.SyncCore;
        }
    });
});