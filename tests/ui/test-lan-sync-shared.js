'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

let peerId = 0;

function client(appId) {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', url: 'https://localhost/' });
    const w = dom.window;
    const host = {};
    w.CX = { syncConfig: { appId }, sync: host };
    w.LZString = require('../../src/static/vendor/lz-string.min.js');
    w.qrcode = require('../../src/static/vendor/qrcode.min.js');
    w.RTCSessionDescription = w.RTCDataChannel = function () {};
    const channel = { readyState: 'open', close() {}, send() {}, bufferedAmount: 0 };
    w.RTCPeerConnection = class {
        constructor() { this.iceGatheringState = 'complete'; }
        createDataChannel() { return channel; }
        async createOffer() { return { type: 'offer', sdp: `v=0\r\no=- ${++peerId} 2 IN IP4 127.0.0.1\r\n` }; }
        async createAnswer() { return { type: 'answer', sdp: 'v=0\r\n' }; }
        async setLocalDescription(sdp) { this.localDescription = sdp; }
        async setRemoteDescription() {}
        close() {}
    };
    for (const file of ['lan-sync-webrtc.js', 'lan-sync-webrtc-ui.js', 'lan-sync-panel.js']) {
        w.eval(readFileSync(join(__dirname, '../../src/static/js/sync', file), 'utf8'));
    }
    assert.equal(w.BK, undefined, '只挂载 CX.sync，不创建 Books 全局');
    const el = selector => w.document.querySelector(selector);
    const paste = text => {
        el('.lan-sync-wrtc-input').value = text;
        el('.lan-sync-wrtc-paste').click();
    };
    const close = () => { host.LanSyncPanel.hide(); w.close(); };
    return { w, host, channel, el, paste, close };
}

const tick = () => new Promise(setImmediate);

test('通用端无需摄像头、书架或原生插件，粘贴发起与应答信令后仅提供数据操作', async () => {
    const a = client('sg'), b = client('sg');
    try {
        a.host.LanSyncPanel.show();
        b.host.LanSyncPanel.show();
        await tick();
        assert.equal(a.el('.lan-sync-card'), null);
        assert.equal(a.el('.lan-sync-manual'), null);
        assert.equal(a.el('.lan-sync-btn-connect'), null);
        assert.ok(a.el('.lan-sync-wrtc-qr svg'));
        assert.ok(a.el('.lan-sync-log'));
        b.paste(a.el('.lan-sync-btn-copy').getAttribute('data-text'));
        await tick();
        assert.ok(b.host.LanSyncPanel.getState().wrtc.answerText);
        a.paste(b.el('.lan-sync-btn-copy').getAttribute('data-text'));
        await tick();
        assert.ok(a.host.LanSyncPanel.getState().wrtc.answerText);
        a.channel.onopen();
        assert.equal(a.el('.lan-sync-wrtc-actions').textContent, '发送数据拉取断开');
        const calls = [];
        a.host.SyncCore = { generateZipBytes: async (mode, opts) => {
            calls.push([mode, Array.from(opts.bookIds)]);
            return new Uint8Array([7]);
        } };
        a.el('.lan-sync-wrtc-push').click();
        await tick();
        assert.deepEqual(calls, [['data', []]]);
        a.channel.onclose();
        assert.equal(a.host.LanSyncPanel.getState().wrtc.answerText, null);
        assert.ok(a.el('.lan-sync-wrtc-create'), '远端断开后允许重新发起');
    } finally { a.close(); b.close(); }
});

test('不同应用的 WebRTC 信令不可互配', async () => {
    const a = client('cx'), b = client('bible');
    try {
        const { signalText } = await a.host.LanSyncWebRTC.createOffer();
        await assert.rejects(b.host.LanSyncWebRTC.acceptOffer(signalText));
    } finally { a.close(); b.close(); }
});
