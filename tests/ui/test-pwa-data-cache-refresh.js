'use strict';
/**
 * PWA 缓存「重新缓存 / 清理数据」回归测试（node:test + JSDOM）
 *
 * 被测行为（src/static/index.html 内联 pwaCache 与安装对话框）：
 *  1) pwaCache.install() 成功后必须清掉 **所有** 其它 bk-data-* 桶
 *     （历史遗留桶 / 上次失败的半成品桶），否则 SW 的跨桶 caches.match()
 *     会命中旧桶 —— 表现为「重新缓存后内容还是旧的」。
 *  2) 有资源下载失败时，安装对话框不得再走「跨桶校验」误报「缓存完整」。
 *  3) 校验只认本次写入的桶：新桶缺失/残缺时，旧桶齐全也不算成功。
 *  4) 清理数据后的重建流程必须同步弹出进度框，不再等 navigator.serviceWorker.ready。
 *  5) 数据版本变化时 refreshLocalDataCaches 走增量更新（checkIndexUpdate），不再清空已下载正文。
 *  6) DataManager.purgeDataCache() 清书城书索引/正文/下载登记，保留 imported- 导入书。
 *
 * 背景（真实反馈）：重新缓存不会清理数据缓存 → 内容不是最新；清理数据能更新到
 * 最新，但点完要过好几秒才弹缓存进度条。
 *
 * 加载方式：JSDOM + window.eval（与 tests/ui/test-back-stack-history-sync.js 同构）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const { JSDOM } = require('jsdom');

const ROOT = join(__dirname, '..', '..');
const INDEX_PATH = join(ROOT, 'src', 'static', 'index.html');
const DM_DIR = join(ROOT, 'src', 'static', 'js', 'data-manager');

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 40));

/** 取出包含指定关键字的第一个内联 <script> 块（跳过带 src 的） */
function extractInlineScript(html, needle) {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (/\bsrc\s*=/.test(m[1] || '')) continue;
    if (m[2].indexOf(needle) !== -1) return m[2];
  }
  throw new Error('未找到包含 ' + needle + ' 的内联脚本块');
}

function makeResponse(body, ct) {
  const contentType = ct || 'application/json';
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status: 200,
    ok: true,
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? contentType : null; } },
    clone() { return makeResponse(body, contentType); },
    text() { return Promise.resolve(text); },
    json() { return Promise.resolve(typeof body === 'string' ? JSON.parse(body) : body); },
  };
}

/** 内存版 CacheStorage：match 语义与浏览器一致（跨桶按创建顺序命中第一个） */
function makeCaches() {
  const buckets = new Map();
  function open(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    const entries = buckets.get(name);
    return Promise.resolve({
      match(url) {
        const hit = entries.get(url);
        return Promise.resolve(hit ? hit.clone() : undefined);
      },
      put(url, res) { entries.set(url, res); return Promise.resolve(); },
      keys() { return Promise.resolve(Array.from(entries.keys())); },
    });
  }
  return {
    open,
    has(name) { return Promise.resolve(buckets.has(name)); },
    keys() { return Promise.resolve(Array.from(buckets.keys())); },
    delete(name) { return Promise.resolve(buckets.delete(name)); },
    match(url) {
      for (const entries of buckets.values()) {
        if (entries.has(url)) return Promise.resolve(entries.get(url).clone());
      }
      return Promise.resolve(undefined);
    },
    _buckets: buckets,
  };
}

function makeFetch() {
  return function (url) {
    const u = String(url);
    if (u.indexOf('version.json') !== -1) return Promise.resolve(makeResponse({ version: '1.2.3' }));
    return Promise.resolve(makeResponse({ ok: true, url: u }));
  };
}

/** 以真实 <script> 方式执行代码：严格模式脚本的顶层 var 才会挂到 window 上
 *  （间接 eval 里 'use strict' 会把 var 关进 eval 自己的作用域，模块间就共享不到了） */
function runAsScript(win, code, label) {
  const s = win.document.createElement('script');
  s.textContent = code;
  win.document.body.appendChild(s);
  if (label && !label.ok(win)) throw new Error('脚本未生效: ' + label.name);
}

/** 加载 index.html 的 pwaCache 内联脚本（不注册 SW、不联网） */
function createIndexEnv() {
  const html = readFileSync(INDEX_PATH, 'utf8');
  const code = extractInlineScript(html, 'window.BK.pwaCache');
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    // 不能用 localhost：BK_ENV 会把 localhost 当作 Capacitor 环境，跳过 PWA 逻辑
    url: 'http://books.test/?zzg',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  win.caches = makeCaches();
  win.fetch = makeFetch();
  // jsdom 没有 Response，install() 写完成标记会用到（最小实现即可）
  win.Response = function Response(body, init) {
    this.body = body;
    this.status = 200;
    this.headers = { get: () => (init && init.headers && init.headers['Content-Type']) || null };
    this.clone = () => this;
  };
  try { delete win.navigator.serviceWorker; } catch (e) {}
  // 与真实页面一致，先加载 head 中的安装事件与独立窗口检测，再初始化 BK_ENV。
  runAsScript(win, extractInlineScript(html, 'function initPwaInstall('));
  runAsScript(win, code, { name: 'BK.pwaCache', ok: (w) => !!(w.BK && w.BK.pwaCache && w.showMandatoryInstallDialog) });
  return { dom, win };
}

/** 加载 data-manager 模块（fake localforage） */
function createDmEnv() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/',
    runScripts: 'dangerously',
  });
  const win = dom.window;
  const mem = new Map();
  win.localforage = {
    createInstance() {
      return {
        getItem(k) { return Promise.resolve(mem.has(k) ? mem.get(k) : null); },
        setItem(k, v) { mem.set(k, v); return Promise.resolve(v); },
        removeItem(k) { mem.delete(k); return Promise.resolve(); },
        clear() { mem.clear(); return Promise.resolve(); },
        keys() { return Promise.resolve(Array.from(mem.keys())); },
      };
    },
  };
  ['dm-shared.js', 'dm-storage.js', 'dm-index.js', 'dm-download.js', 'dm-book-ops.js', 'dm-api.js']
    .forEach((f) => runAsScript(win, readFileSync(join(DM_DIR, f), 'utf8')));
  runAsScript(win, '', { name: 'window.DataManager', ok: (w) => !!w.DataManager });
  return { dom, win, mem };
}

describe('pwaCache.install：数据桶生命周期', () => {
  test('成功后删掉所有其它 bk-data-* 桶（含 localStorage 未记录的遗留桶）', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json', './b.json'];
    const c = win.caches;

    // 旧在用桶 + 更早的遗留桶 + 同名半成品桶
    await (await c.open('bk-data-0.0.1')).put('./a.json', makeResponse({ old: 1 }));
    await (await c.open('bk-data-0.0.0')).put('./a.json', makeResponse({ old: 0 }));
    await (await c.open('bk-data-9.9.9')).put('./stale.json', makeResponse({ stale: 1 }));
    win.localStorage.setItem('bk_pwa_bucket', 'bk-data-0.0.1');

    const res = await win.BK.pwaCache.install('install', null, '9.9.9');

    assert.equal(res.failed, 0);
    assert.equal(res.bucket, 'bk-data-9.9.9', 'install 应回传本次写入的桶名');
    assert.equal(res.version, '9.9.9', 'install 应回传解析出的版本号');

    const keys = await c.keys();
    assert.deepEqual(
      keys.filter((k) => k.indexOf('bk-data-') === 0),
      ['bk-data-9.9.9'],
      '除当前桶外的数据桶必须全部删除，否则跨桶 match 会命中旧数据'
    );

    const target = await c.open('bk-data-9.9.9');
    const entries = (await target.keys()).filter((k) => k !== './__bk_bundle__').sort();
    assert.deepEqual(entries, ['./a.json', './b.json'], '半成品桶里的旧条目必须先清空再写入');
    assert.ok((await target.keys()).includes('./__bk_bundle__'), '安装成功后必须写完成标记（SW 只认带标记的包）');

    assert.equal(win.localStorage.getItem('bk_pwa_bucket'), 'bk-data-9.9.9');
    assert.equal(win.localStorage.getItem('bk_pwa_version'), '9.9.9');
  });

  test('有资源失败时保留旧桶、丢弃残缺新桶，且不误报成功', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json', './b.json'];
    const c = win.caches;
    await (await c.open('bk-data-0.0.1')).put('./a.json', makeResponse({ old: 1 }));
    win.localStorage.setItem('bk_pwa_bucket', 'bk-data-0.0.1');

    // 让 ./b.json 下载失败
    win.fetch = function (url) {
      const u = String(url);
      if (u.indexOf('./b.json') !== -1) return Promise.resolve({ status: 500, headers: { get() { return 'text/plain'; } } });
      return Promise.resolve(makeResponse({ ok: true }));
    };

    const res = await win.BK.pwaCache.install('install', null, '9.9.9');
    assert.ok(res.failed > 0, '应有失败资源');
    const keys = await c.keys();
    assert.equal(keys.indexOf('bk-data-9.9.9'), -1, '残缺新桶必须被丢弃');
    assert.ok(keys.indexOf('bk-data-0.0.1') !== -1, '旧桶必须保留供重试/离线使用');
    assert.equal(win.localStorage.getItem('bk_pwa_version'), null, '失败时不得写入版本号');
  });
});

describe('安装对话框：不再跨桶误判', () => {
  test('下载阶段有失败 → 直接提示重试，不进入验证', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    await (await win.caches.open('bk-data-0.0.1')).put('./a.json', makeResponse({ old: 1 }));
    let completed = false;
    win.BK.pwaCache.install = function () {
      return Promise.resolve({ ok: 0, total: 1, failed: 1, version: '9.9.9', bucket: 'bk-data-9.9.9' });
    };
    win.showMandatoryInstallDialog('install', '9.9.9', function () { completed = true; });
    await tick(60);

    const status = win.document.getElementById('bkInstallStatus').textContent;
    assert.match(status, /资源下载失败/);
    assert.equal(win.document.getElementById('bkInstallRetry').style.display, 'block');
    assert.equal(completed, false, '失败时不得回调 onComplete');
    assert.equal(win.__bkUpdateInProgress, false, '失败后必须释放安装锁');
  });

  test('新桶缺失但旧桶齐全 → 仍判失败（校验只认本次写入的桶）', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    await (await win.caches.open('bk-data-0.0.1')).put('./a.json', makeResponse({ old: 1 }));
    let completed = false;
    win.BK.pwaCache.install = function () {
      // 声称成功，但 bk-data-9.9.9 实际不存在（模拟写入被中断）
      return Promise.resolve({ ok: 1, total: 1, failed: 0, version: '9.9.9', bucket: 'bk-data-9.9.9' });
    };
    win.showMandatoryInstallDialog('install', '9.9.9', function () { completed = true; });
    await tick(80);

    const status = win.document.getElementById('bkInstallStatus').textContent;
    assert.match(status, /部分资源未完整/);
    assert.equal(completed, false, '旧桶不能替新桶"证明"缓存完整');
    assert.equal(win.document.getElementById('bkInstallRetry').style.display, 'block');
  });
});

describe('清理数据后重建缓存：进度框不再迟到', () => {
  test('recache 标志下同步弹出进度框，不等 SW ready', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    win.BK_APP_VERSION = '1.2.3';
    win.sessionStorage.setItem('bk_recache_after_clear', '1');

    win.checkPwaStartupCache();

    // 同步断言：同一 tick 内遮罩/进度条必须已经存在
    assert.ok(win.document.getElementById('bkInstallMask'), '进度框应同步出现，而不是等 SW 安装/预缓存完成');
    assert.ok(win.document.getElementById('bkInstallProgressBar'));
    assert.equal(win.sessionStorage.getItem('bk_recache_after_clear'), null, '标志位应只消费一次');
    assert.equal(win.__bkUpdateInProgress, true, '安装期间应加锁，防止 controllerchange 打断');

    await tick(1400);
    assert.equal(win.document.getElementById('bkInstallMask'), null, '完成后应关闭遮罩');
    assert.equal(win.__bkUpdateInProgress, false, '完成后必须释放安装锁');
    const keys = await win.caches.keys();
    assert.deepEqual(keys, ['bk-data-1.2.3']);
    assert.equal(win.localStorage.getItem('bk_pwa_version'), '1.2.3');
  });
});

describe('refreshLocalDataCaches：按数据版本门控', () => {
  test('无数据版本 / 版本未变 → 不触发更新', async () => {
    const { win } = createIndexEnv();
    let calls = 0;
    win.DataManager = { checkIndexUpdate() { calls++; return Promise.resolve({ updated: true }); } };

    assert.equal(await win.refreshLocalDataCaches(), false, '无版本号时应保守跳过');
    assert.equal(calls, 0);

    win.BK_DATA_VERSION = '2026121304';
    win.localStorage.setItem('bk_data_version', '2026121304');
    assert.equal(await win.refreshLocalDataCaches(), false, '版本未变时不应清正文');
    assert.equal(calls, 0);
  });

  test('数据版本变化 → 增量更新一次并记录版本，重复调用不再触发', async () => {
    const { win } = createIndexEnv();
    let calls = 0;
    win.DataManager = { checkIndexUpdate() { calls++; return Promise.resolve({ updated: true }); } };
    win.BK_DATA_VERSION = '2026121400';
    win.localStorage.setItem('bk_data_version', '2026121304');

    assert.equal(await win.refreshLocalDataCaches(), true);
    assert.equal(calls, 1);
    assert.equal(win.localStorage.getItem('bk_data_version'), '2026121400');

    assert.equal(await win.refreshLocalDataCaches(), false);
    assert.equal(calls, 1, '同版本重复调用不得重复更新');
  });

  test('检查失败/部分失败/取消/跳过 → 不写已应用版本，下次启动仍会重试', async () => {
    const { win } = createIndexEnv();
    win.BK_DATA_VERSION = '2026121500';
    win.localStorage.setItem('bk_data_version', '2026121400');

    const results = [
      { updated: false, error: 'network' },
      { updated: true, failedBooks: 1 },
      { updated: true, cancelled: true },
      { updated: false, skipped: true },
      null,
    ];
    for (const result of results) {
      win.DataManager = { checkIndexUpdate() { return Promise.resolve(result); } };
      assert.equal(await win.refreshLocalDataCaches(), false);
      assert.equal(win.localStorage.getItem('bk_data_version'), '2026121400',
        '未完整成功不得写入版本标记: ' + JSON.stringify(result));
      assert.equal(await win.refreshLocalDataCaches(), false, '版本标记未变，下次仍应触发检查');
    }
  });

  test('检查完成但没有需要更新的内容 → 记录版本且不重复检查', async () => {
    const { win } = createIndexEnv();
    let calls = 0;
    win.DataManager = {
      checkIndexUpdate() {
        calls++;
        return Promise.resolve({ updated: false, needUpdate: false });
      },
    };
    win.BK_DATA_VERSION = '2026121500';
    win.localStorage.setItem('bk_data_version', '2026121400');

    assert.equal(await win.refreshLocalDataCaches(), false);
    assert.equal(win.localStorage.getItem('bk_data_version'), '2026121500');
    await win.refreshLocalDataCaches();
    assert.equal(calls, 1, '已确认最新版本后不应再次进入数据层更新');
  });
});

describe('方案B：等待中的新 SW = 有新构建，仅提示、不自动更新', () => {
  test('开启自动检查 + 有等待中的新 SW → 只提示，不自动下载安装', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    win.localStorage.setItem('bk_auto_check_update', '1');
    win.localStorage.setItem('bk_pwa_version', '1.0.0');
    let prompted = 0;
    win.AppUpdate = { silentCheckUpdate() { prompted++; } };
    let installed = false;
    win.BK.pwaCache.install = function () {
      installed = true;
      return Promise.resolve({ ok: 1, total: 1, failed: 0, version: '1.2.3', bucket: 'bk-data-1.2.3' });
    };
    win.__bkSwWaiting = { postMessage() {} };

    win.checkPendingSwBuild({ waiting: {} });
    await tick(80);

    assert.equal(prompted, 1, '应提示用户发现新构建');
    assert.equal(installed, false, '用户确认前不得自动下载更新');
    assert.equal(win.document.getElementById('bkInstallMask'), null, '不得直接弹安装进度框');
    assert.ok(!win.__bkUpdateInProgress, '不得提前进入安装流程');
  });

  test('关闭自动检查更新 + 有等待中的新 SW → 启动不检查、不提示', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    win.localStorage.setItem('bk_pwa_version', '1.0.0');
    let prompted = 0;
    win.AppUpdate = { silentCheckUpdate() { prompted++; } };
    let installed = false;
    win.BK.pwaCache.install = function () {
      installed = true;
      return Promise.resolve({ ok: 1, total: 1, failed: 0, version: '1.2.3', bucket: 'bk-data-1.2.3' });
    };

    win.checkPendingSwBuild({ waiting: {} });
    await tick(80);

    assert.equal(prompted, 0, '未开启自动检查更新时不得发起更新检查');
    assert.equal(installed, false);
    assert.equal(win.document.getElementById('bkInstallMask'), null);
  });

  test('首次安装（无本地版本）不触发「新构建」提示', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    win.localStorage.setItem('bk_auto_check_update', '1');
    let prompted = 0;
    win.AppUpdate = { silentCheckUpdate() { prompted++; } };
    let called = false;
    win.BK.pwaCache.install = function () { called = true; return Promise.resolve({ ok: 1, total: 1, failed: 0, version: '1', bucket: 'bk-data-1' }); };
    win.checkPendingSwBuild({ waiting: {} });
    await tick(50);
    assert.equal(prompted, 0, '首装交给首装流程，不应在这里提示');
    assert.equal(called, false);
    assert.equal(win.document.getElementById('bkInstallMask'), null);
  });

  test('同一会话只提示一次（避免反复打扰）', async () => {
    const { win } = createIndexEnv();
    win.__bkCoreUrls = ['./a.json'];
    win.localStorage.setItem('bk_auto_check_update', '1');
    win.localStorage.setItem('bk_pwa_version', '1.0.0');
    let count = 0;
    win.AppUpdate = { silentCheckUpdate() { count++; } };
    win.BK.pwaCache.install = function () { return Promise.resolve({ ok: 1, total: 1, failed: 0, version: '1', bucket: 'bk-data-1' }); };

    win.checkPendingSwBuild({ waiting: {} });
    await tick(40);
    win.checkPendingSwBuild({ waiting: {} });
    await tick(40);
    assert.equal(count, 1, '同一会话第二次不应再提示');
  });
});

describe('安装包记录对齐（SW 迁移场景）', () => {
  test('带完成标记的包 → 把本地版本/桶记录对齐到当前构建（避免重复整包下载）', async () => {
    const { win } = createIndexEnv();
    win.BK_APP_VERSION = '1.2.3';
    const c = await win.caches.open('bk-data-1.2.3');
    await c.put('./__bk_bundle__', makeResponse('1.2.3'));
    win.localStorage.setItem('bk_pwa_version', '0.9.0');

    assert.equal(await win.reconcileBundleRecord(), true);
    assert.equal(win.localStorage.getItem('bk_pwa_version'), '1.2.3');
    assert.equal(win.localStorage.getItem('bk_pwa_bucket'), 'bk-data-1.2.3');
  });

  test('包没有完成标记 → 不对齐（旧模型或安装未完成的包）', async () => {
    const { win } = createIndexEnv();
    win.BK_APP_VERSION = '1.2.3';
    const c = await win.caches.open('bk-data-1.2.3');
    await c.put('./a.json', makeResponse({ ok: 1 }));
    win.localStorage.setItem('bk_pwa_version', '0.9.0');

    assert.equal(await win.reconcileBundleRecord(), false);
    assert.equal(win.localStorage.getItem('bk_pwa_version'), '0.9.0');
  });

  test('SW 迁移包（bk-bundle-*）带完成标记 → 同样对齐到当前构建', async () => {
    const { win } = createIndexEnv();
    win.BK_APP_VERSION = '1.2.3';
    const c = await win.caches.open('bk-bundle-1.2.3');
    await c.put('./__bk_bundle__', makeResponse('1.2.3'));
    win.localStorage.setItem('bk_pwa_version', '0.9.0');

    assert.equal(await win.reconcileBundleRecord(), true, '应识别 SW 迁移后的隔离包');
    assert.equal(win.localStorage.getItem('bk_pwa_version'), '1.2.3');
    assert.equal(win.localStorage.getItem('bk_pwa_bucket'), 'bk-bundle-1.2.3');
  });
});

describe('DataManager.purgeDataCache：刷新数据层缓存', () => {
  test('清索引/清单 + 书城书正文，保留导入书与用户数据', async () => {
    const { win, mem } = createDmEnv();
    mem.set('zl_index', { version: 1, series: [], books: [{ id: 'books-1-1001' }] });
    mem.set('zl_manifest', { version: 1 });
    mem.set('zl_book:books-1-1001', { id: 'books-1-1001', chapters: [] });
    mem.set('zl_book:imported-abc', { id: 'imported-abc', chapters: [] });
    mem.set('zl_ci:books-1-1001', { id: 'books-1-1001', chapters: [] });
    mem.set('zl_ci:imported-abc', { id: 'imported-abc', chapters: [] });
    mem.set('zl_ci_ids', ['books-1-1001', 'imported-abc']);
    mem.set('zl_downloaded_ids', ['books-1-1001', 'imported-abc']);
    win.localStorage.setItem('bk_wordcount:books-1-1001', '12345');
    win.localStorage.setItem('bk_wordcount:imported-abc', '6789');
    win.localStorage.setItem('bk_highlights', '[{"x":1}]');

    const res = await win.DataManager.purgeDataCache();

    assert.equal(res.books, 1, '只清书城书正文');
    assert.equal(res.index, true);
    assert.equal(mem.has('zl_index'), false);
    assert.equal(mem.has('zl_manifest'), false);
    assert.deepEqual(Array.from(mem.get('zl_ci_ids')), ['imported-abc'], '保留下来的导入书内容索引需重新登记（否则全文搜索丢导入书）');
    assert.equal(mem.has('zl_book:books-1-1001'), false, '书城书正文应被清掉（下次打开按最新数据重下）');
    assert.equal(mem.has('zl_ci:books-1-1001'), false);
    assert.ok(mem.has('zl_book:imported-abc'), '导入书正文必须保留');
    assert.ok(mem.has('zl_ci:imported-abc'), '导入书内容索引必须保留');
    assert.deepEqual(mem.get('zl_downloaded_ids'), ['imported-abc'], '下载登记只剔除书城书');
    assert.equal(win.localStorage.getItem('bk_wordcount:books-1-1001'), null, '字数缓存随正文作废');
    assert.equal(win.localStorage.getItem('bk_wordcount:imported-abc'), '6789');
    assert.equal(win.localStorage.getItem('bk_highlights'), '[{"x":1}]', '用户划线笔记不得受影响');
  });
});
