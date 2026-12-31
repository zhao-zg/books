// 可选浏览器回归：在 Books 下运行 node scripts/test-sync-dav.js。
// 默认用同级 _pw 的 playwright-core 和 Edge，也可指定 PLAYWRIGHT_PATH、BROWSER_PATH。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const path = require('node:path');

// node --test 自动发现本文件时，普通单测不依赖浏览器或同级应用。
if (process.env.NODE_TEST_CONTEXT && !process.env.PLAYWRIGHT_PATH) {
    test.skip('WebDAV 浏览器回归请单独运行 node scripts/test-sync-dav.js');
    return;
}
const root = path.resolve(__dirname, '../..');
const { chromium } = require(process.env.PLAYWRIGHT_PATH ? path.resolve(process.env.PLAYWRIGHT_PATH) :
    require.resolve('playwright-core', { paths: [path.join(root, '_pw'), __dirname] }));

const first = { path: '../resource/大本/1/1.pdf', label: '第一首', catName: '大本', addedAt: 1700000000000 };
const second = { ...first, path: '../resource/大本/1/2.pdf', label: '第二首', addedAt: first.addedAt + 1 };
const note = { id: 'mark1', start: 1, end: 3, text: '划线', note: '测试笔记', color: 'green', timestamp: first.addedAt };
const plan = { id: 'p1', type: 'one', planIds: ['one'], year: 2025, startDate: '2025-01-01' };
const day1 = { at: '2025-01-01T12:00:00.000Z' }, day2 = { at: '2025-01-02T12:00:00.000Z' };
const bookmark = { id: 'bm1', batchPath: '2025-01', chapterNum: 1, viewType: 'cx', dayIndex: 0,
    path: '2025-01/1/cx', scrollY: 210, title: '第一篇', timestamp: first.addedAt };
const cases = {
    sg: {
        a: { sg_footprints: [first], sg_version_pref: 'jianpu', sg_jianpu_view: '1' },
        b: { sg_footprints: [second], sg_chord_mode: 'easy' },
        merged: { sg_footprints: [first, second] },
        remove: { sg_footprints: [second] }, deleted: `footprint:${first.addedAt}:${first.path}`
    },
    bible: {
        a: { '/bible/1_1.htm': [note], cx_reading_plans: [{ ...plan, completed: { 1: day1 } }] },
        b: { bible_favorites: [{ bookIndex: 1, chapter: 1, section: 1, time: first.addedAt }],
            cx_reading_plans: [{ ...plan, completed: { 2: day2 } }] },
        merged: { cx_reading_plans: [{ ...plan, completed: { 1: day1, 2: day2 } }] },
        remove: { '/bible/1_1.htm': null }, deleted: 'highlight:/bible/1_1.htm:mark1'
    },
    cx: {
        a: { cx_bookmarks: [bookmark], 'cx_scroll:2025-01/1/cx': '210' },
        b: { '/2025-01/1_cx.htm': [note], 'cx_speech:2025-01/1/cx': { pct: 42, day: 0, ts: first.addedAt } },
        remove: { cx_bookmarks: null }, deleted: 'bookmark:2025-01/1/cx:0'
    }
};

// 四款应用共用同一个临时目录。真实 HTTP 收发，内存中按请求路径保存文件并校验条件写入。
const files = new Map();
const requests = [];
const user = '回环', password = '仅供回环测试';
const auth = 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
let version = 0, conflict;
const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    requests.push(req.method + ' ' + req.url);
    if (req.headers.authorization !== auth) return res.writeHead(403).end();
    const old = files.get(req.url);
    if (req.method === 'MKCOL' && req.url === '/dav/bk-sync/') return res.writeHead(201).end();
    if (req.method === 'GET') {
        if (!old) return res.writeHead(404).end();
        const mime = req.url.endsWith('.zip') ? 'application/zip' : 'application/json';
        return res.writeHead(200, { ETag: old.etag, 'Content-Type': mime }).end(old.body);
    }
    if (req.method !== 'PUT') return res.writeHead(405).end();
    // 模拟另一设备在 GET 与 PUT 之间更新版本；重试必须重新读取 ETag。
    if (old && conflict === req.url) {
        old.etag = `"v${++version}"`;
        conflict = null;
    }
    if (old ? req.headers['if-match'] !== old.etag : req.headers['if-none-match'] !== '*') {
        return res.writeHead(412).end();
    }
    const etag = `"v${++version}"`;
    const raw = Buffer.concat(chunks);
    files.set(req.url, { etag, body: req.url.endsWith('.zip') ? raw : raw.toString('utf8') });
    res.writeHead(old ? 204 : 201, { ETag: etag }).end();
});

// 只拦截该应用已分发的静态文件；除临时 WebDAV 外不放行任何网络访问。
function fixture(app, origin) {
    const books = app === 'books';
    const initial = books ? ['back-stack.js', 'shelf.js', 'highlight/highlight-shared.js', 'bookmark.js',
        'sync/sync-shared.js', 'sync/sync-data-collect.js', 'sync/sync-core.js', 'shared/sync/dav.js',
        'sync/sync-webdav.js', 'sync/sync-webdav-trigger.js', 'sync/webdav-config.js', 'webdav-manager.js',
        'sync/data-sync-page.js'] : ['vendor/localforage.min.js', 'theme-toggle.js', 'sync-adapter.js', 'shared/sync/index.js'];
    if (!books && app !== 'sg') initial.unshift('sponsor-schedule.js', 'sponsor-core.js');
    const assets = new Map();
    const boot = initial.map(file => 'js/' + file);
    if (books) boot.unshift('vendor/localforage.min.js', 'vendor/jszip.min.js');
    const lazy = books ? [] : ['js/shared/sync/sync.css', 'js/shared/sync/dav.js', 'js/shared/sync/records.js'];
    for (const file of [...boot, ...lazy]) {
        assets.set('/' + file, readFileSync(path.join(root, app, 'src/static', file)));
    }
    const html = '<!doctype html><meta charset="utf-8"><body>' +
        boot.map(file => `<script src="${file}"></script>`).join('');
    return route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname.startsWith('/dav/')) return route.continue();
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
        if (!assets.has(url.pathname)) return route.abort();
        const type = url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        return route.fulfill({ contentType: type + '; charset=utf-8', body: assets.get(url.pathname) });
    };
}

// 直接操作业务存储，避免通过被测适配器自身生成或校验样本。
async function storage(page, fields, write = false) {
    return page.evaluate(async ({ fields, write }) => {
        const result = {};
        for (const [key, value] of Object.entries(fields)) {
            if (key.startsWith('/') || key === 'cx_bookmarks') {
                const storeName = key === 'cx_bookmarks' ? 'bookmarks' : 'highlights';
                const db = localforage.createInstance({ name: 'cx', storeName, driver: localforage.INDEXEDDB });
                if (write && value === null) await db.removeItem(key);
                else if (write) await db.setItem(key, value);
                result[key] = await db.getItem(key);
            } else {
                if (write) localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
                const raw = localStorage.getItem(key);
                result[key] = typeof value === 'string' ? raw : JSON.parse(raw);
            }
        }
        return result;
    }, { fields, write });
}

async function open(page, app, saved = false) {
    await page.evaluate(() => window.toggleThemePanel());
    await page.locator(app === 'bible' ? '#cxDataSync' : '#dataSyncBtn').click();
    const panel = page.locator('#stmn-sync-dialog');
    const url = new URL('/dav/', page.url()).href;
    if (saved) {
        assert.equal(await panel.locator('[name=server]').inputValue(), url);
        assert.equal(await panel.locator('[name=user]').inputValue(), user);
        assert.equal(await panel.locator('[name=password]').inputValue(), '');
    } else {
        await panel.locator('[name=server]').fill(url);
        await panel.locator('[name=user]').fill(user);
    }
    await panel.locator('[name=password]').fill(password);
}

async function sync(page, expected, file, put = false) {
    const start = requests.length;
    const panel = page.locator('#stmn-sync-dialog');
    await panel.locator('[type=submit]').click();
    await panel.locator('[type=submit]:enabled').waitFor();
    assert.match(await panel.locator('[role=status]').innerText(), expected);
    const methods = put ? ['GET', 'PUT'] : ['GET'];
    assert.deepEqual(requests.slice(start), methods.map(method => method + ' ' + file));
}

test('WebDAV 双端浏览器回环：同目录按应用隔离', async suite => {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    suite.after(() => { server.close(); server.closeAllConnections(); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch(process.env.BROWSER_PATH ?
        { executablePath: process.env.BROWSER_PATH } : { channel: 'msedge' });
    suite.after(() => browser.close());
    await suite.test('books 私人目标、真实 ZIP、自动重试、刷新后解密和手动停用', async t => {
        const serve = fixture('books', origin);
        const manifest = '/dav/bk-sync/manifest-v2.json';
        const errors = [];
        async function init(page) {
            await page.evaluate(async () => {
                window.DataManager = { getCachedIndex: () => ({ books: [{ id: 'city' }] }) };
                BKStorage.init();
                await WebDavManager.ensureCryptoReady();
                BK.DataSyncPage.show();
            });
        }
        const pages = await Promise.all([0, 1].map(async () => {
            const context = await browser.newContext({ serviceWorkers: 'block' });
            t.after(() => context.close());
            await context.route('**/*', serve);
            const page = await context.newPage();
            page.setDefaultTimeout(8000);
            page.on('pageerror', err => errors.push(err.message));
            await page.goto(origin);
            await init(page);
            await page.locator('#dscWebdavAddBtn').click();
            await page.locator('#dscAddUrl').fill(origin + '/dav/');
            await page.locator('#dscAddUser').fill(user);
            await page.locator('#dscAddPass').fill(password);
            await page.locator('#dscAddSaveBtn').click();
            await page.locator('#dscWebdavSelect').waitFor();
            assert.doesNotMatch(await page.evaluate(() => localStorage.bk_webdav_configs), /仅供回环测试/);
            return page;
        }));
        const [a, b] = pages;
        async function transfer(page, pulled, pushed) {
            await page.locator('[data-action=sync-now]').click();
            await page.locator('[data-action=sync-now]:enabled').waitFor();
            assert.match(await page.locator('#dscSyncState').textContent(), new RegExp(`拉取 ${pulled} · 推送 ${pushed}`));
        }
        await a.evaluate(async () => {
            BKShelf.add('city', { note: '书架笔记' });
            await BKBookmark.add({ path: 'city/1', bookId: 'city', note: '书签笔记', silent: true });
        });
        await transfer(a, 0, 1);
        assert.ok(requests.includes('MKCOL /dav/bk-sync/'));
        const firstFile = '/dav/bk-sync/' + JSON.parse(files.get(manifest).body).books.city.file;
        assert.equal(files.get(firstFile).body.subarray(0, 2).toString(), 'PK');
        await transfer(b, 1, 0);
        await b.evaluate(() => { BKShelf.removeNote('city'); BKShelf.setFavorite('city', true); });
        conflict = manifest;
        await transfer(b, 0, 1);
        assert.equal(conflict, null);
        assert.equal(requests.filter(req => req === 'PUT ' + manifest).length, 3);
        await transfer(a, 1, 0);
        for (const page of pages) {
            await page.reload();
            await init(page);
            assert.deepEqual(await page.evaluate(async () => [BKShelf.get('city').note, BKShelf.isFavorite('city'),
                (await BKBookmark.getAll())[0].note]), [null, true, '书签笔记']);
            const start = requests.length;
            await transfer(page, 0, 0);
            assert.deepEqual(requests.slice(start), ['GET ' + manifest]);
            await page.locator('#dscWebdavSelect').selectOption('');
            assert.equal(await page.locator('[data-action=sync-now]').isDisabled(), true);
        }
        assert.deepEqual(errors, []);
    });
    for (const [app, data] of Object.entries(cases)) {
        await suite.test(app + ' 条件写入、双向合并、删除、刷新持久化与无变更重放', t => run(t, app, data));
    }

    async function run(t, app, data) {
        const serve = fixture(app, origin);
        const file = `/dav/stmn-${app}-v1.json`;
        const errors = [];
        const pages = await Promise.all([data.a, data.b].map(async sample => {
            const context = await browser.newContext({ serviceWorkers: 'block' });
            t.after(() => context.close());
            await context.route('**/*', serve);
            const page = await context.newPage();
            page.setDefaultTimeout(10000);
            page.on('pageerror', err => errors.push(err.message));
            await page.goto(origin);
            await storage(page, { ...sample, excluded: '仅本机' }, true);
            await open(page, app);
            return page;
        }));
        const [a, b] = pages;
        const merged = { ...data.a, ...data.b, ...data.merged };
        await sync(a, /已更新服务器/, file, true);
        const original = files.get(file).body;
        const before = await storage(b, merged);
        conflict = file;
        await sync(b, /HTTP 412/, file, true);
        assert.equal(files.get(file).body, original);
        assert.deepEqual(await storage(b, merged), before, '冲突时不应提前导入');
        await sync(b, /本机有更新/, file, true);
        await sync(a, /本机有更新/, file);

        async function check(expected) {
            const { body } = files.get(file);
            assert.doesNotMatch(body, /仅本机|仅供回环测试/);
            const packet = JSON.parse(body);
            assert.equal(packet.app, app);
            for (const page of pages) {
                await page.reload();
                assert.deepEqual(await storage(page, expected), expected);
                assert.deepEqual(await page.evaluate(async app => {
                    const store = localforage.createInstance({ name: 'stmn_sync_' + app, storeName: 'records',
                        driver: localforage.INDEXEDDB });
                    return store.getItem('baseline');
                }, app), packet);
                await open(page, app, true);
                await sync(page, /两端数据一致/, file);
            }
        }
        await check(merged);
        await storage(b, data.remove, true);
        await sync(b, /已更新服务器/, file, true);
        await sync(a, /本机有更新/, file);
        assert.equal(JSON.parse(files.get(file).body).records[data.deleted].deleted, true);
        await check({ ...merged, ...data.remove });
        assert.deepEqual(errors, []);
    }
});
