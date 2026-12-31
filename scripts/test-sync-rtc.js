// 可选浏览器回归：node scripts/test-sync-rtc.js [sg|books|bible|cx] [--source]
// PLAYWRIGHT_PATH 可指定外置 playwright-core 目录，BROWSER_PATH 可指定 Edge/Chromium。
// 默认测同级仓库的实际分发文件；--source 用 Books 共享源，方便分发前调试。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');

// node --test 会自动找到 test-*.js，普通单测不要求安装浏览器或签出同级应用。
if (process.env.NODE_TEST_CONTEXT && !process.env.PLAYWRIGHT_PATH) {
    test.skip('WebRTC 浏览器回归请单独运行 node scripts/test-sync-rtc.js');
    return;
}
const books = path.resolve(__dirname, '..');
const { chromium } = require(process.env.PLAYWRIGHT_PATH ? path.resolve(process.env.PLAYWRIGHT_PATH) :
    require.resolve('playwright-core', { paths: [path.join(books, '../_pw'), __dirname] }));
const args = process.argv.slice(2);
const origin = 'http://127.0.0.1';
const rtc = ['lan-sync-webrtc.js', 'lan-sync-webrtc-ui.js', 'lan-sync-panel.js'];
const vendors = ['qrcode.min.js', 'lz-string.min.js', 'jsqr.min.js'];
const dialog = '#bk-lan-sync-wrtc-receive-dialog';

// 只提供同步 UI 所需的静态文件。路由在浏览器内拦截，不监听端口，也不访问外网。
function fixture(app) {
    const shared = app !== 'books';
    const root = path.resolve(books, '..', app, 'src/static');
    const files = new Map();
    const add = (url, file = path.join(root, url)) => files.set('/' + url, readFileSync(file));
    const initial = shared ? [
        ...(app === 'sg' ? ['css/style.css'] : ['js/sponsor-schedule.js', 'js/sponsor-core.js']),
        'js/vendor/localforage.min.js', 'js/theme-toggle.js', 'js/sync-adapter.js', 'js/shared/sync/index.js'
    ] : [
        'css/style/css-popups.css', 'css/style/css-data-sync.css', 'css/style/css-lan-sync.css',
        'vendor/localforage.min.js', 'vendor/jszip.min.js', ...vendors.map(f => 'vendor/' + f),
        'js/back-stack.js', 'js/shelf.js', 'js/highlight/highlight-shared.js', 'js/bookmark.js',
        ...['shared', 'file-picker', 'txt', 'epub', 'epub-style', 'html-converter', 'markdown', 'pdf',
            'storage', 'zip', 'orchestrator'].map(f => 'js/import-manager/import-' + f + '.js'),
        ...['sync-shared.js', 'book-convert.js', 'sync-data-collect.js', 'sync-core.js', 'lan-sync-qr.js',
            'lan-sync.js', ...rtc, 'data-sync-page.js'].map(f => 'js/sync/' + f)
    ];
    for (const url of initial) {
        if (url !== 'js/shared/sync/index.js') add(url);
    }
    if (shared) {
        const sources = ['shared/sync/index.js', 'shared/sync/records.js', 'shared/sync/sync.css',
            'src/static/css/style/css-lan-sync.css', ...vendors.map(f => 'src/static/vendor/' + f),
            ...rtc.map(f => 'src/static/js/sync/' + f)];
        for (const file of sources) {
            add('js/shared/sync/' + path.basename(file), args.includes('--source') ? path.join(books, file) : undefined);
        }
    }
    files.set('/', '<!DOCTYPE html><meta charset="utf-8"><body>' + initial.map(url => url.endsWith('.css') ?
        `<link rel="stylesheet" href="${url}">` : `<script src="${url}"></script>`).join(''));
    return route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || !files.has(url.pathname)) return route.abort();
        const type = url.pathname === '/' ? 'text/html' : url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        return route.fulfill({ contentType: type + '; charset=utf-8', body: files.get(url.pathname) });
    };
}

async function open(page, app) {
    await page.goto(origin);
    if (app !== 'books') {
        if (app === 'sg') await page.locator('.theme-toggle-btn').click();
        else await page.evaluate(() => window.toggleThemePanel());
        await page.locator(app === 'bible' ? '#cxDataSync' : '#dataSyncBtn').click();
        await page.locator('[data-sync=lan]').click();
    } else {
        await page.evaluate(() => { BKStorage.init(); BK.DataSyncPage.show(); });
        await page.locator('[data-action=lan-sync]').click();
    }
    await page.locator('.lan-sync-wrtc-copy .lan-sync-btn-copy').waitFor();
}

async function pair(a, b) {
    // 双方进面板都先有 offer。读取复制按钮的完整文本，不读写系统剪贴板。
    const signal = page => page.locator('.lan-sync-wrtc-copy .lan-sync-btn-copy').getAttribute('data-text');
    async function paste(page, text) {
        await page.locator('.lan-sync-wrtc-input').fill(text);
        await page.locator('.lan-sync-wrtc-paste').click();
    }
    await paste(b, await signal(a));
    await b.locator('.lan-sync-wrtc-input').waitFor({ state: 'detached' });
    await paste(a, await signal(b));
    for (const page of [a, b]) await page.locator('.lan-sync-wrtc-connected').waitFor();
}

async function confirm(page, title, accept) {
    const mask = page.locator(dialog);
    await mask.waitFor();
    assert.match(await mask.locator('.lan-sync-code-dialog-title').innerText(), title);
    await mask.locator(accept ? '.lan-sync-code-dialog-ok' : '.lan-sync-code-dialog-cancel').click();
    await mask.waitFor({ state: 'detached' });
}

function log(page, hasText) {
    return page.locator('.lan-sync-log-entry').filter({ hasText }).first().waitFor();
}

async function exchange(a, b, localKey) {
    const push = a.locator(`.lan-sync-wrtc-push[data-mode=${localKey ? 'data' : 'full'}]`);
    if (localKey) assert.equal(await a.locator('.lan-sync-wrtc-push[data-mode=full]').count(), 0);
    await push.click();
    await b.locator(dialog).waitFor();
    await log(a, /已发出 .*请在对方设备确认接收/);
    const empty = () => b.evaluate(key => key ? !localStorage.getItem(key) : !BKShelf.all().length, localKey);
    assert.ok(await empty(), '接收确认前不得写入');
    await confirm(b, /接收/, false);
    await log(b, /已拒绝接收/);
    assert.ok(await empty(), '拒绝后不得写入');
    await push.click();
    await confirm(b, /接收/, true);
    await log(b, /导入完成：成功 [1-9]/);
}

async function pull(a, b) {
    await a.locator('.lan-sync-wrtc-pull').click();
    await confirm(b, /允许对方拉取/, false);
    await log(a, /对方拒绝发送/);
    assert.equal(await a.locator(dialog).count(), 0);
    await a.locator('.lan-sync-wrtc-pull').click();
    await confirm(b, /允许对方拉取/, true);
    await confirm(a, /接收/, true);
    await log(a, /导入完成：成功 [1-9]/);
}

async function songs(a, b) {
    const visits = Array.from({ length: 180 }, (_, i) => ({ path: `../resource/大本/1/${i + 1}.pdf`,
        label: '诗歌 ' + (i + 1), catName: '大本', addedAt: 1700000000000 + i }));
    await a.evaluate(rows => {
        localStorage.sg_footprints = JSON.stringify(rows);
        localStorage.sg_version_pref = 'jianpu';
        localStorage.excluded = '仅本机';
    }, visits);
    await b.evaluate(() => { localStorage.sg_chord_mode = 'easy'; });
    await exchange(a, b, 'sg_footprints');
    assert.deepEqual(await b.evaluate(() => JSON.parse(localStorage.sg_footprints)), visits);
    assert.deepEqual(await b.evaluate(() => [localStorage.sg_jianpu_view, localStorage.sg_chord_mode,
        localStorage.getItem('excluded')]), ['1', 'easy', null]);
    await b.evaluate(() => { localStorage.removeItem('sg_version_pref'); localStorage.removeItem('sg_jianpu_view'); });
    await pull(a, b);
    assert.deepEqual(await a.evaluate(() => [localStorage.sg_chord_mode, localStorage.getItem('sg_version_pref')]), ['easy', null]);
    await b.locator('.lan-sync-back').click();
    await a.locator('.lan-sync-wrtc-connected').waitFor({ state: 'hidden' });
    assert.match(await b.locator('#stmn-sync-dialog [role=status]').innerText(), /刷新/);
    await Promise.all([b.waitForEvent('load'), b.locator('[data-sync=refresh]').click()]);
    assert.deepEqual(await b.evaluate(() => JSON.parse(localStorage.sg_footprints)), visits);
    assert.equal(await b.evaluate(async () => {
        const store = localforage.createInstance({ name: 'stmn_sync_sg', storeName: 'records' });
        return (await store.getItem('baseline')).records.sg_version_pref.deleted;
    }), true);
}

async function reading(a, b) {
    // 压缩后仍大于发送缓冲高水位，覆盖多轮 DataChannel 分片发送和重组。
    const text = randomBytes(320 * 1024).toString('base64');
    const source = 'imported-直连';
    await a.evaluate(async ({ id, text }) => {
        const store = ImportManager.getImportStore();
        await store.setItem('imported_book:' + id, { id, title: '直连测试', format: 'md',
            chapters: [{ number: 1, title: '第一章', content: [{ type: 'paragraph', text }] }] });
        await store.setItem('imported_ids', [id]);
        BKShelf.add(id);
        await BKBookmark.add({ path: id + '/1', bookId: id, note: '书签笔记', silent: true });
        localStorage.setItem('bk_progress:' + id, '1');
        localStorage.setItem('bk_lastread_ts:' + id, '100');
    }, { id: source, text });
    await exchange(a, b, null);
    const target = await b.evaluate(() => BKShelf.all()[0].bookId);
    assert.notEqual(target, source);
    assert.equal(await b.evaluate(id => localStorage.getItem('bk_progress:' + id), target), '1');
    await b.evaluate(id => {
        localStorage.setItem('bk_progress:' + id, '2');
        localStorage.setItem('bk_lastread_ts:' + id, '200');
    }, target);
    await pull(a, b);
    assert.deepEqual(await a.evaluate(id => [localStorage.getItem('bk_progress:' + id), BKShelf.all().length], source), ['2', 1]);
    await b.reload();
    assert.deepEqual(await b.evaluate(async ({ id, text }) => {
        const book = await ImportManager.getImportStore().getItem('imported_book:' + id);
        const marks = await BKBookmark.getAll();
        return [book.chapters[0].content[0].text === text, marks.length, marks[0].path, marks[0].note];
    }, { id: target, text }), [true, 1, target + '/1', '书签笔记']);
}

async function highlights(a, b, app) {
    const bible = app === 'bible';
    const key = bible ? 'bible_history' : 'cx_scroll:2025-01/1/cx';
    const value = bible ? JSON.stringify([{ bookIndex: 1, chapter: 2, time: 1700000000000 }]) : '135';
    const path = bible ? '/bible/1_2.htm' : '/2025-01/1_cx.htm';
    const rows = [{ id: 'mark1', start: 0, end: 2, text: '经文', color: 'blue', note: '我的笔记', timestamp: 1700000000123 }];
    await a.evaluate(({ key, value }) => localStorage.setItem(key, value), { key, value });
    await b.evaluate(({ path, rows }) => localforage.createInstance({ name: 'cx', storeName: 'highlights' })
        .setItem(path, rows), { path, rows });
    await exchange(a, b, key);
    assert.equal(await b.evaluate(key => localStorage.getItem(key), key), value);
    await b.evaluate(key => localStorage.removeItem(key), key);
    await pull(a, b);
    for (const page of [a, b]) {
        await page.reload();
        assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
        assert.deepEqual(await page.evaluate(path => localforage.createInstance({ name: 'cx', storeName: 'highlights' })
            .getItem(path), path), rows);
    }
}

const apps = args.filter(arg => arg !== '--source');
const scenarios = { sg: songs, books: reading, bible: highlights, cx: highlights };
for (const app of apps.length ? apps : Object.keys(scenarios)) {
    assert.ok(Object.hasOwn(scenarios, app), '用法：node scripts/test-sync-rtc.js [sg|books|bible|cx] [--source]');
    test(app + ' WebRTC 文本配对、拒绝、接收、反向拉取与刷新落地', async t => {
        const serve = fixture(app);
        const browser = await chromium.launch(process.env.BROWSER_PATH ?
            { executablePath: process.env.BROWSER_PATH } : { channel: 'msedge' });
        t.after(() => browser.close());
        const errors = [];
        const pages = await Promise.all([0, 1].map(async () => {
            const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
            await context.route('**/*', serve);
            const page = await context.newPage();
            page.setDefaultTimeout(15000);
            page.on('pageerror', err => errors.push(err.message));
            return page;
        }));
        try {
            await Promise.all(pages.map(page => open(page, app)));
            await pair(...pages);
            await scenarios[app](...pages, app);
            assert.deepEqual(errors, []);
        } catch (err) {
            for (const page of pages) t.diagnostic((await page.locator('.lan-sync-log, [role=status]').allInnerTexts()).join('\n'));
            t.diagnostic(errors.join('\n'));
            throw err;
        }
    });
}
