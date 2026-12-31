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

    test('信令经过随包 qrcode 和 jsQR 实际编码/扫码后仍能还原 SDP', () => {
        var sdp = 'v=0\r\no=- 1234 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' +
            'a=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' +
            'c=IN IP4 0.0.0.0\r\na=mid:0\r\na=sendrecv\r\na=ice-ufrag:abcd\r\na=ice-pwd:efghijkl\r\n' +
            'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF\r\na=setup:actpass\r\na=sctp-port:5000\r\n';
        var text = win.BK.LanSyncWebRTC.encodeSignal({ type: 'offer', sdp: sdp });
        const qr = require('../../src/static/vendor/qrcode.min.js')(0, 'M');
        const jsQR = require('../../src/static/vendor/jsqr.min.js');
        qr.addData(text);
        qr.make();
        const modules = qr.getModuleCount(), size = (modules + 8) * 4;
        const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
        for (let y = 0; y < modules * 4; y++) {
            for (let x = 0; x < modules * 4; x++) {
                if (!qr.isDark(y >> 2, x >> 2)) continue;
                const offset = ((y + 16) * size + x + 16) * 4;
                pixels.fill(0, offset, offset + 3);
            }
        }
        const scanned = jsQR(pixels, size, size);
        assert.ok(scanned);
        assert.deepEqual(win.BK.LanSyncWebRTC.decodeSignal(scanned.data), { type: 'offer', sdp });
        // 比较同为可复制 ASCII 的负载，而非比较 UTF-16 码元数与二维码字节数。
        const raw = Buffer.from(JSON.stringify({ type: 'offer', sdp })).toString('base64');
        assert.ok(text.length < raw.length);
    });

    test('仍可解码此前复制的 UTF16 信令', () => {
        const payload = { type: 'answer', sdp: 'v=0\r\n' };
        const text = 'bk-wrtc-v1:' + win.LZString.compressToUTF16(JSON.stringify(payload));
        assert.deepEqual(win.BK.LanSyncWebRTC.decodeSignal(text), payload);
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

    test('WebRTC 对端请求拉取时本机必须先确认，拒绝不生成 ZIP', async () => {
        const dc = makeFakeDC(), frames = [], generated = [];
        dc.send = data => frames.push(typeof data === 'string' ? JSON.parse(data) : data);
        installFakeRTC(dc);
        win.BK.SyncCore = { generateZipBytes: async mode => { generated.push(mode); return new Uint8Array([9]); } };
        win.BK.openDialog = opts => {
            document.body.innerHTML = opts.html;
            return { mask: document.body, close: opts.onClose };
        };
        try {
            await win.BK.LanSyncWebRTC.createOffer({});
            const request = () => dc.onmessage({ data: JSON.stringify({ type: 'pull', mode: 'full' }) });
            request();
            await Promise.resolve();
            assert.deepEqual(generated, []);
            assert.match(document.body.textContent, /书籍文件/);
            document.querySelector('.lan-sync-code-dialog-cancel').click();
            await new Promise(setImmediate);
            assert.deepEqual(generated, []);
            assert.equal(frames[0].type, 'error');
            request();
            document.querySelector('.lan-sync-code-dialog-ok').click();
            await new Promise(setImmediate);
            assert.deepEqual(generated, ['full']);
            assert.equal(frames[1].type, 'file-start');
            assert.deepEqual([...frames[2]], [9]);
        } finally {
            win.BK.LanSyncWebRTC.close();
            uninstallFakeRTC();
            delete win.BK.openDialog;
            delete win.BK.SyncCore;
        }
    });

    test('旧连接打包结束后不能把数据发送到新连接', async () => {
        const dc = makeFakeDC(), other = makeFakeDC(), frames = [];
        other.send = data => frames.push(data);
        installFakeRTC(dc);
        try {
            const rtc = win.BK.LanSyncWebRTC;
            let finish;
            win.BK.SyncCore = { generateZipBytes: () => new Promise(resolve => { finish = resolve; }) };
            await rtc.createOffer({});
            const pending = rtc.push([], {});
            rtc.close();
            installFakeRTC(other);
            await rtc.createOffer({});
            finish(new Uint8Array([1]));
            await assert.rejects(pending, /断开/);
            assert.deepEqual(frames, []);
        } finally {
            win.BK.LanSyncWebRTC.close();
            uninstallFakeRTC();
            delete win.BK.SyncCore;
        }
    });

    test('控制帧写入失败时 push / pull 不得报告成功或发送残片', async () => {
        const dc = makeFakeDC();
        let chunks = 0;
        dc.send = data => { if (typeof data === 'string') throw new Error('send failed'); chunks++; };
        installFakeRTC(dc);
        try {
            const rtc = win.BK.LanSyncWebRTC;
            win.BK.SyncCore = { generateZipBytes: async () => new Uint8Array([1]) };
            await rtc.createOffer({});
            await assert.rejects(rtc.push([], {}));
            await assert.rejects(rtc.pull({}));
            assert.equal(chunks, 0);
        } finally {
            win.BK.LanSyncWebRTC.close();
            uninstallFakeRTC();
            delete win.BK.SyncCore;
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
