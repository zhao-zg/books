'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

async function app(t) {
    const { window: w } = new JSDOM('', { url: 'https://localhost/', runScripts: 'outside-only' });
    t.after(() => w.close());
    const saved = [{ id: 'one', url: 'https://one.test/' }, { id: 'two', url: 'https://two.test/' }];
    w.localStorage.setItem('bk_webdav_configs', JSON.stringify(saved));
    w.BK_WEBDAV_PRESETS = [{ id: 'public' }];
    for (const file of ['sync/webdav-config.js', 'webdav-manager.js', 'sync/data-sync-page.js']) {
        w.eval(readFileSync(join(__dirname, '../src/static/js', file), 'utf8'));
    }
    await w.WebDavManager.ensureCryptoReady();
    return w;
}

test('选择公共书库后，不显示假的私人选中项，也不能触发手动同步', async t => {
    const w = await app(t);
    w.WebDavManager.setActiveConfig('public');
    let calls = 0;
    w.BK.SyncWebDAVTrigger = { runSync: async () => { calls++; } };
    w.BK.DataSyncPage.show();
    const selector = w.document.querySelector('#dscWebdavSelect');
    assert.equal(selector.value, '');
    w.document.querySelector('[data-action="sync-now"]').click();
    assert.equal(calls, 0);
    selector.value = 'one';
    selector.dispatchEvent(new w.Event('change'));
    assert.equal(w.WebDavManager.getSyncConfig().id, 'one');
    assert.equal(w.WebDavManager.getActiveConfig().id, 'public');
});

test('浏览、切换和删除书库不能隐式转移后台同步目的地', async t => {
    const { WebDavManager: dav } = await app(t);
    dav.setActiveConfig('two');
    assert.equal(dav.getSyncConfig(), null);
    assert.throws(() => dav.setSyncConfig('public'));
    dav.setSyncConfig('one');
    dav.setActiveConfig('public');
    assert.equal(dav.getSyncConfig().id, 'one');
    dav.deleteConfig('one');
    assert.equal(dav.getSyncConfig(), null);
    assert.equal(dav.getActiveConfig().id, 'public');
    dav.setSyncConfig('two');
    dav.setSyncConfig('');
    assert.equal(dav.getSyncConfig(), null);
});
