/**
 * Service Worker for 书报 - 电子书阅读应用
 * App 版本: {{APP_VERSION}}
 * Build: {{BUILD_ID}}
 *
 * 缓存策略（v5，安装包由页面进度条统一安装）：
 *  - 应用资源只有一份「安装包」：bk-data-{version}（页面 BK.pwaCache.install 写入，
 *    全量成功后才写完成标记 ./__bk_bundle__）。SW 不再预缓存应用资源，
 *    避免 SW 与页面进度条各自下载一遍（旧模型每次部署约 12MB 重复下载）。
 *  - bk-main 退化为纯运行时缓存（图片 / PDF 资源 / 按需资源），
 *    应用资源一律优先从安装包读取，所以 bk-main 里的旧副本不会遮挡新版本；
 *    一次性迁移完成后会删掉它（当时它存的是整份旧应用）。
 *  - SW install 不做全量预缓存；activate 不参与版本管理（只 claim）。
 *  - 旧模型迁移（一次性）：老用户的页面只会在「SW 刷新 bk-main」时拿到新代码，
 *    因此当存在活跃 worker 且还没有完成标记的安装包时，install 会把整份清单
 *    写进 bk-data-{APP_VERSION} 并打标记，activate 时删掉旧的 bk-main。
 *    迁移完成后一律由页面进度条安装（新页面会在检测到待激活的新 SW 时提示安装）。
 *  - 版本检测文件（version.json）与运行时配置始终走网络。
 *  - 应用包内的数据索引（zl-data/books-index.json 等）由 data-manager 以
 *    cache:'no-cache' 请求，SW 不介入，避免旧缓存遮挡新数据。
 */

const CACHE_NAME = 'bk-main';
const DATA_CACHE_PREFIX = 'bk-data-';
const HOT_META_CACHE = 'hot-meta';
const HOT_META_KEY = 'https://hot.local/meta';
let _hotMetaCache = null;
let _hotMetaLoadedAt = 0;

async function readHotMeta(force) {
  if (!force && _hotMetaCache && (Date.now() - _hotMetaLoadedAt) < 2000) return _hotMetaCache;
  try {
    const cache = await caches.open(HOT_META_CACHE);
    const res = await cache.match(HOT_META_KEY);
    _hotMetaCache = res ? await res.json() : null;
  } catch (e) { _hotMetaCache = null; }
  _hotMetaLoadedAt = Date.now();
  return _hotMetaCache;
}

function activeHotCacheFromMeta(meta) {
  if (meta && meta.app && meta.activeVersion) return 'hot-' + meta.app + '-' + meta.activeVersion;
  return '';
}

/** 当前激活的统一热更桶（hot-<app>-<version>）优先查找；目录请求兼容 index.html 别名 */
async function matchHotCache(request, normalizedUrl) {
  const meta = await readHotMeta();
  const hotName = activeHotCacheFromMeta(meta);
  if (!hotName) return null;
  const candidates = [];
  if (normalizedUrl) candidates.push(normalizedUrl);
  if (request) candidates.push(request);
  try {
    const path = new URL(request.url).pathname;
    const url = new URL(request.url);
    if (path.endsWith('/')) candidates.push(url.origin + path + 'index.html');
    else if (path.endsWith('/index.html')) candidates.push(url.origin + path.slice(0, -10));
  } catch (e) {}
  try {
    const cache = await caches.open(hotName);
    for (const cand of candidates) {
      try {
        const hit = await cache.match(cand);
        if (hit) return hit;
      } catch (e) {}
    }
  } catch (e) {}
  return null;
}

// SW 迁移老用户时专用的安装包前缀：与老页面进度条写入的 bk-data-* 隔离，
// 避免老页面安装过程中的 preClean/deleteOldBuckets 把正在迁移的包删掉。
const STAGE_BUNDLE_PREFIX = 'bk-bundle-';
// 安装包完成标记：由「最后一个写入」保证包完整，SW 也据此判断是否需要迁移
const BUNDLE_MARKER = './__bk_bundle__';
// 迁移进度戳：同一构建重试时据此跳过已下载条目（断点续传），避免每次重下整包
const BUNDLE_STAMP = './__bk_build__';
// 本 SW 对应的应用版本（构建时注入，供迁移路径命名安装包）
const APP_VERSION = '{{APP_VERSION}}';
// 本次构建的唯一 ID（构建时注入，用于判断迁移进度是否属于同一构建）
const BUILD_ID = '{{BUILD_ID}}';

const CONFIG = {
  TIMEOUT: 5000,
  CACHEABLE_TYPES: ['basic', 'cors']
};

// 旧模型迁移用清单（构建时由 index.html 的 __bkCoreUrls 注入，含 data/ 与全部静态资源）。
// 仅用于一次性迁移，不再参与日常预缓存；迁移完成后由页面进度条安装。
const APP_CORE_URLS = [/* __APP_CORE_URLS__ */];

// vendor/cmaps + vendor/standard_fonts + KaTeX woff2，构建时扫描注入。
// 同为旧模型迁移清单的一部分（保证首次离线打开中文 PDF 可用）。
const VENDOR_CMAP_FONT_URLS = [/* __VENDOR_PRECACHE_URLS__ */];

// --------------------------------------------------------------------------
// 1. 生命周期
// --------------------------------------------------------------------------

// 允许返回 text/html 的 URL（应用页面本体）；其余资源若返回 HTML 就是伪装页
const HTML_OK_URLS = ['./', './index.html'];

async function cacheUrls(cache, urls) {
  const batchSize = 6;
  const failedUrls = [];
  for (let i = 0; i < urls.length; i += batchSize) {
    const batch = urls.slice(i, i + batchSize);
    await Promise.all(batch.map(async url => {
      try {
        // ★ App/PWA 预缓存请求携带豁免头，且校验内容后再写缓存：
        //   服务端伪装拦截返回 200 + text/html，用 cache.add() 会把伪装页当成功写进去，
        //   表现为「缓存齐全但整个应用都是伪装页」。
        const res = await fetch(new Request(url, {
          cache: 'reload',
          headers: { 'X-BK-Client': 'sw' }
        }));
        if (!res || res.status !== 200) throw new Error('HTTP ' + (res && res.status));
        const ct = res.headers.get('content-type') || '';
        if (ct.indexOf('text/html') !== -1) {
          if (HTML_OK_URLS.indexOf(url) === -1) throw new Error('unexpected HTML (disguise page?)');
          if (await _isDisguiseHtml(res)) throw new Error('disguise page, refuse to cache');
        }
        await cache.put(url, res);
      } catch (e) {
        failedUrls.push(url);
        console.warn('[SW] Cache refresh failed:', url, e);
      }
    }));
  }
  return { failed: failedUrls.length, failedUrls: failedUrls };
}

// ── 安装包（bk-data-*）辅助 ────────────────────────────────────────────
// 完成标记由安装流程最后写入，因此「有标记 = 整包可用」。
// 只有唯一的当前包会保留标记（切换成功后会删掉旧包）。

function _isBundleName(name) {
  return name.indexOf(DATA_CACHE_PREFIX) === 0 || name.indexOf(STAGE_BUNDLE_PREFIX) === 0;
}

function _bundleVersion(name) {
  return String(name || '')
    .replace(DATA_CACHE_PREFIX, '')
    .replace(STAGE_BUNDLE_PREFIX, '');
}

function _compareBundle(a, b) {
  const pa = _bundleVersion(a).replace(/^v/, '').split('.').map(Number);
  const pb = _bundleVersion(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? -1 : 1;
  }
  // 同版本优先页面进度条安装的 bk-data-*（校验最完整）
  const da = a.indexOf(DATA_CACHE_PREFIX) === 0 ? 0 : 1;
  const db = b.indexOf(DATA_CACHE_PREFIX) === 0 ? 0 : 1;
  if (da !== db) return da - db;
  return 0;
}

/** 找到完整的安装包（优先版本号最高的），没有返回 null */
async function findCompleteBundle() {
  try {
    const keys = await caches.keys();
    const names = keys.filter(_isBundleName).sort(_compareBundle);
    for (const name of names) {
      try {
        const cache = await caches.open(name);
        if (await cache.match(BUNDLE_MARKER)) return { name: name, cache: cache };
      } catch (e) { /* 单个包损坏时继续看下一个 */ }
    }
  } catch (e) { /* caches 不可用 */ }
  return null;
}

/** 删除除 keepName 之外的所有安装包 */
async function deleteOtherBundles(keepName) {
  try {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => _isBundleName(k) && k !== keepName)
      .map(k => caches.delete(k)));
  } catch (e) {}
}

// 当前安装包（记忆化）。页面装好新包后会 postMessage(BK_BUNDLE_UPDATED) 让其失效。
// ★ 只记忆「找到了」的结果：首次安装完成前会短暂没有包，不能把 null 缓存下来，
//   否则会一直走 bk-main/网络，直到 SW 被回收重启。
let _activeBundle = null;

async function getActiveBundle() {
  if (_activeBundle) return _activeBundle;
  const found = await findCompleteBundle();
  if (found) _activeBundle = found;
  return found;
}

function invalidateBundle() {
  _activeBundle = null;
}

/**
 * 旧模型一次性迁移：把整份清单写进版本化安装包并打完成标记，同时删掉旧的 bk-main。
 * 老用户的页面只会在「SW 刷新 bk-main」时拿到新代码，所以这一步必须由 SW 完成；
 * 迁移完成后由页面进度条接管安装。
 *
 * ★ 使用独立的 bk-bundle-* 桶：老页面同时也会用 bk-data-{新版本} 自行更新，
 *   两边若写同一个桶，老页面的 preClean/失败清理会把迁移中的桶删掉，导致
 *   迁移必然失败、页面每次更新后又被旧 SW 的 bk-main 拉回旧版本。
 * ★ 下载失败的 URL 自动重试；同一构建再次触发 install 时跳过已下载条目续传，
 *   避免弱网下一个资源失败就要把 ~10MB 整包重新下载一遍（「更新一直失败」）。
 * 返回 true 表示迁移成功。
 */
async function migrateLegacyCache() {
  const bucketName = STAGE_BUNDLE_PREFIX + (APP_VERSION || 'legacy');
  const urls = Array.from(new Set(
    APP_CORE_URLS.concat(VENDOR_CMAP_FONT_URLS).filter(u => u && u !== BUNDLE_MARKER)
  ));
  if (!urls.length) return false;
  let cache = await caches.open(bucketName);
  const prevStamp = await cache.match(BUNDLE_STAMP);
  const prevBuild = prevStamp ? await prevStamp.text() : '';
  let pending = urls;
  if (prevBuild !== String(BUILD_ID)) {
    // 新的构建：旧进度作废，重新开始
    await caches.delete(bucketName).catch(() => {});
    cache = await caches.open(bucketName);
    try {
      await cache.put(BUNDLE_STAMP, new Response(String(BUILD_ID), {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      }));
    } catch (e) {}
    pending = urls;
  } else {
    // 同一构建的重试：续传，只补缺失的 URL
    pending = [];
    for (const url of urls) {
      let hit = null;
      try { hit = await cache.match(url); } catch (e) {}
      if (!hit) pending.push(url);
    }
  }
  let failedUrls = pending;
  for (let attempt = 1; attempt <= 3 && failedUrls.length; attempt++) {
    const res = await cacheUrls(cache, failedUrls);
    failedUrls = res.failedUrls || [];
    if (failedUrls.length && attempt < 3) {
      await new Promise(resolve => setTimeout(resolve, attempt * 400));
    }
  }
  if (failedUrls.length > 0) {
    // 不完整：不写标记、不切换；保留半成品与进度戳，下次 install 续传
    console.warn('[SW] 迁移未完成（' + failedUrls.length + ' 个资源失败，已保留进度待续传）');
    return false;
  }
  await cache.put(BUNDLE_MARKER, new Response(String(APP_VERSION || '1'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  }));
  // 保证命中这份新包（删除其它安装包，包括老页面落入的 bk-data-*）
  await deleteOtherBundles(bucketName);
  // 旧 bk-main 里是整份旧应用，迁移后已无人使用（SW 优先读安装包）：
  // 在这里删而不是等 activate —— install 与 activate 不一定在同一个 worker 实例，
  // 靠实例变量判断会漏删，白白占着十几 MB。
  try { await caches.delete(CACHE_NAME); } catch (e) {}
  return true;
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      let migrated = false;
      let installFailed = false;
      try {
        // 只有「已安装过的老用户」（存在活跃 worker）才做迁移；
        // 全新安装一律交给页面进度条，避免重复下载。
        const hasActive = !!self.registration.active;
        if (hasActive) {
          const existing = await findCompleteBundle();
          if (!existing) {
            // v3 统一热更已启用（hot-meta 有 activeVersion）时，应用资源由 hot-app-ver 桶提供，
            // 不做旧安装包迁移（否则每次部署新版本 SW 都会后台全量下载核心资源）
            let hotActive = '';
            try {
              // 用全局 caches.match 读取，避免 caches.open 创建空的 hot-meta 桶
              const metaRes = await caches.match(HOT_META_KEY);
              const meta = (metaRes && typeof metaRes.json === 'function') ? await metaRes.json() : null;
              if (meta && meta.app && meta.activeVersion) hotActive = 'hot-' + meta.app + '-' + meta.activeVersion;
            } catch (e) {}
            if (!hotActive) {
              migrated = await migrateLegacyCache();
              installFailed = !migrated;
            }
          }
        }
      } catch (e) {
        console.warn('[SW] 迁移异常（保留现有缓存）:', e);
        installFailed = true;
      }
      // 迁移成功必须立刻接管并让页面刷新到新版本；
      // 常规更新则等页面把安装包装好后通过 SKIP_WAITING 显式激活，
      // 避免「新 SW 抢跑、应用包还是旧的」中途状态。
      if (migrated) {
        try { self.skipWaiting(); } catch (e) {}
      }
      // 迁移失败必须让 install 失败：否则新 SW 会一直 waiting，
      // 而老页面没有「待激活新 SW」的提示逻辑，会永远停在旧版本。
      // 失败后浏览器下次检查更新会自动重试。
      if (installFailed) throw new Error('legacy migration incomplete');
    })()
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      try {
        await self.clients.claim();
      } catch (e) {
        // clients.claim 失败不阻塞激活
      }
    })()
  );
});

// --------------------------------------------------------------------------
// 2. URL 规范化 (处理中文路径)
// --------------------------------------------------------------------------

function normalizeUrl(urlStr) {
  try {
    let url = new URL(urlStr);
    let decodedPath = decodeURIComponent(url.pathname);
    
    if (decodedPath.endsWith('/index.html')) {
      decodedPath = decodedPath.slice(0, -10);
    }
    
    // 目录补全斜杠
    if (!decodedPath.split('/').pop().includes('.') && !decodedPath.endsWith('/')) {
      decodedPath += '/';
    }

    return url.origin + decodedPath;
  } catch (e) {
    return urlStr;
  }
}

// --------------------------------------------------------------------------
// 3. 请求拦截
// --------------------------------------------------------------------------

// 始终走网络、不缓存的文件（版本检测 + 运行时配置覆盖用）
const NETWORK_ONLY = ['version.json', 'config.json'];

function isNetworkOnly(url) {
  try {
    const path = new URL(url).pathname;
    return NETWORK_ONLY.some(f => path.endsWith('/' + f) || path === '/' + f || path.endsWith(f));
  } catch (e) { return false; }
}

/**
 * 判断请求是否为数据 CDN 请求（路径包含 /zl-data/）
 */
function isDataCDN(url) {
  try {
    const u = new URL(url);
    return u.pathname.includes('/zl-data/');
  } catch (e) { return false; }
}

// /release.json 与 /zl-data/* 都由页面更新引擎自己校验并管理，
// SW 不拦截、不缓存，避免 Cache Storage 里残留旧 manifest / 旧分片。
function isDataRequest(url) {
  try {
    const u = new URL(url);
    return isDataCDN(url) || u.pathname === '/release.json' || u.pathname.endsWith('/release.json');
  } catch (e) { return false; }
}

// 应用外壳特征：真实 index.html 必然包含（用不带引号的裸词，避免构建改写引号后失效）。
// ★ 必须先按外壳特征放行，再做特征串判定：
//   真实页面内嵌了伪装维护页（#bkMaintenance），文案里同样有「请下载APK离线使用」
//   「请发送到桌面缓存使用」，若只按特征串判断，缓存里的真页面会被永久判为伪装页，
//   表现为：联网时一切正常，断网冷启动却只能退回「当前页面尚未缓存」兜底页。
const APP_SHELL_MARKERS = ['homeView', 'bkMaintenance', '__bkCoreUrls'];

/**
 * 判断响应是否为伪装页 HTML（服务端拦截函数对未验证请求返回 200 + text/html）
 * 数据文件（JSON）出现 HTML 一定是污染；页面 HTML 需先排除应用外壳，再看伪装页特征串。
 */
async function _isDisguiseHtml(response) {
  if (!response) return false;
  const ct = response.headers.get('content-type') || '';
  if (ct.indexOf('text/html') === -1) return false;
  try {
    const text = await response.clone().text();
    // 应用外壳：真页面，放行
    if (APP_SHELL_MARKERS.some(m => text.indexOf(m) !== -1)) return false;
    // 其余 HTML：按伪装页特征串判定（服务端自包含伪装页零外部引用）
    return text.indexOf('请下载APK离线使用') !== -1
      || text.indexOf('请发送到桌面缓存使用') !== -1;
  } catch (e) { return false; }
}

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  try {
    const request = event.request;

    // ── 跨域请求直接透传，不拦截 ──────────────────────────────────
    // WebDAV 等外部服务的请求不应被 SW 缓存策略干扰，
    // 避免：超时/缓存旧数据/CORS 错误被吞掉/取消下载不生效等问题。
    const requestUrl = new URL(request.url);
    if (requestUrl.origin !== self.location.origin) return;
    // 统一热更发布文件（release/manifest）始终走网络，不缓存
    if (requestUrl.pathname.indexOf('/hot/') !== -1) return;
    // PWA 旧引导壳部署在 /app/（引导 SW scope），业务 SW 不得拦截
    if (/(^|\/)app(\/|$)/.test(requestUrl.pathname)) return;

    const normalizedUrl = normalizeUrl(request.url);

    // ── 安装/更新时 cacheAllBooks 使用 cache:'no-cache' 发起请求，───
    // 由页面侧显式调用 cache.put 管理，SW 不再介入，避免双重写缓存竞争。
    // 必须最先检查：否则 zl-data 索引请求会被 isDataCDN 分支拦截走
    // staleWhileRevalidate，导致页面侧把旧缓存写进新数据桶。
    // ★ 但「导航」请求必须排除：Chrome 的下拉刷新 / location.reload()
    //   其 Request.cache 同样是 'no-cache'，若一并放行，离线刷新会直接
    //   ERR_INTERNET_DISCONNECTED（SW 缓存明明有页面也用不上）。
    // ★ no-store 请求（热更文件下载 / 版本探测 / 统计上报等）同样显式要走网络，
    //   不能拿 SW 缓存里的旧 js/css 充数（会导致热更“文件大小不符”失败）。
    if ((request.cache === 'no-cache' || request.cache === 'no-store') && request.mode !== 'navigate') return;

    // ── 数据请求处理 ─────────────────────────────────────────────────
    // 书籍数据由 data-manager.js 通过 localforage 管理，更新引擎自己负责
    // release→manifest→索引/分片哈希链；SW 对 /zl-data/ 与 /release.json
    // 直接透传，绝不写入 Cache Storage。
    if (isDataRequest(request.url)) {
      event.respondWith((async () => {
        try {
          return await fetch(request, { cache: 'no-store' });
        } catch (e) {
          // 数据请求失败：让请求正常失败，由 data-manager.js 处理离线逻辑
          return new Response(
            JSON.stringify({ error: 'offline', message: '书籍数据不可用（离线状态）' }),
            { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
          );
        }
      })());
      return;
    }

    // ── 版本/目录文件：网络优先，离线时才降级缓存 ─────────────────────
    if (isNetworkOnly(request.url)) {
      event.respondWith((async () => {
        try {
          return await fetch(request, { cache: 'no-store' });
        } catch (e) {
          try {
          // navigation 请求失败：先尝试根路径 + 原始/规范化 URL 缓存兜底
          // ★ 伪装页污染的缓存条目不作为兑底
          const fallback = (await caches.match('./'))
            || (await caches.match(request))
            || (await caches.match(normalizedUrl));
          if (fallback && !(await _isDisguiseHtml(fallback))) return fallback;
          } catch (cacheErr) {
            // 缓存查询也失败，继续往下
          }
          // 缓存也没有 → navigation 返回离线页面，其他请求 503
          if (request.mode === 'navigate') {
            return new Response(getOfflineHTML(), {
              headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
          }
          return new Response('Network error', { status: 503 });
        }
      })());
      return;
    }

    // ── 默认策略：安装包 → 运行时缓存 → 网络 ────────────────────────
    // 应用资源只认「有完成标记的安装包」：安装中途的新包没有标记，
    // 因此不会被命中，页面在整个安装期间继续用旧包（切换是原子的）。
    event.respondWith((async () => {
      try {
        // 1. 统一热更桶优先（用户确认后激活的 hot-<app>-<version>）
        let cached = null;
        try {
          cached = await matchHotCache(request, normalizedUrl);
        } catch (e) {}
        // 2. 应用安装包（bk-data-*，取版本最高且有完成标记的包）
        if (!cached) {
          try {
            const bundle = await getActiveBundle();
            if (bundle) {
              cached = (await bundle.cache.match(request)) || (await bundle.cache.match(normalizedUrl));
            }
          } catch (e) {}
        }
        // 3. 运行时缓存（bk-main：图片 / 字体 / 按需资源）
        if (!cached) {
          cached = await caches.match(request) || await caches.match(normalizedUrl);
        }
        if (cached) {
          if (request.mode === 'navigate') {
            // 页面导航：真页面 HTML 与伪装页 HTML 同为 text/html，需读 body 区分
            if (!(await _isDisguiseHtml(cached))) return cached;
            console.warn('[SW] 缓存命中但为伪装页，丢弃走网络:', request.url);
          } else if ((cached.headers.get('content-type') || '').indexOf('text/html') === -1) {
            return cached;
          } else {
            console.warn('[SW] 数据缓存命中但为 HTML（污染），丢弃走网络:', request.url);
          }
        }

        // 2. 缓存未命中（或污染）→ 从网络取并写缓存
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), CONFIG.TIMEOUT);
        try {
          const response = await fetch(request, { signal: controller.signal });
          clearTimeout(timeoutId);

          // 伪装页（HTML）绝不写入缓存；其余 200 响应写缓存
          if (response && response.status === 200 && CONFIG.CACHEABLE_TYPES.includes(response.type)
            && !(await _isDisguiseHtml(response))) {
            const responseClone = response.clone();
            try {
              const cache = await caches.open(CACHE_NAME);
              // 用 event.waitUntil 延长 SW 生命周期，确保大文件写完再休眠
              const writePromise = cache.put(request, responseClone)
                .then(() => {
                  if (request.url !== normalizedUrl) {
                    return cache.put(normalizedUrl, response.clone());
                  }
                })
                .catch(() => {/* 写缓存失败不影响正常响应 */});
              event.waitUntil(writePromise);
            } catch (cacheWriteErr) {
              // 缓存写入失败不影响返回
            }
          }
          return response;
        } catch (fetchErr) {
          clearTimeout(timeoutId);
          throw fetchErr;
        }
      } catch (err) {
        // 缓存和网络都失败 → navigation 先尝试根路径缓存兜底（cache key 可能是 './'）
        // ★ 伪装页污染的缓存条目不作为兑底
        if (request.mode === 'navigate') {
          try {
            const hotFallback = await matchHotCache(request, normalizedUrl);
            if (hotFallback && !(await _isDisguiseHtml(hotFallback))) return hotFallback;
            const fallback = await caches.match('./');
            if (fallback && !(await _isDisguiseHtml(fallback))) return fallback;
          } catch (e) {}
          return new Response(getOfflineHTML(), {
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
        return new Response('', { status: 503, statusText: 'Offline' });
      }
    })());
  } catch (err) {
    // 顶层兜底：处理 event.respondWith 调用前的同步异常
    try {
      event.respondWith(new Response('Service Worker Error', { status: 500 }));
    } catch (e) {
      // respondWith 已被调用或不可用，忽略
    }
  }
});

// --------------------------------------------------------------------------
// 4. 工具
// --------------------------------------------------------------------------

function getOfflineHTML() {
  return `<!DOCTYPE html><html lang="zh-CN"><body><div style="text-align:center;margin-top:50px;"><h1>📱 离线状态</h1><p>当前页面尚未缓存</p><button onclick="location.reload()">刷新重试</button></div></body></html>`;
}

self.addEventListener('message', event => {
  if (!event.data) return;

  if (event.data.type === 'SKIP_WAITING') self.skipWaiting();

  // 页面把新的安装包装好（写完完成标记）后通知：让 SW 丢掉记忆化的当前包
  if (event.data.type === 'BK_BUNDLE_UPDATED') {
    invalidateBundle();
    event.waitUntil(getActiveBundle());
  }

  if (event.data.type === 'HOT_META_CHANGED') {
    _hotMetaCache = null;
    _hotMetaLoadedAt = 0;
  }

  if (event.data.type === 'CLEAR_ALL_CACHES') {
    event.waitUntil(
      caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
    );
  }

  // 查询当前缓存状态（通过 MessageChannel port 回复）
  if (event.data.type === 'CACHE_INFO') {
    const port = event.ports && event.ports[0];
    if (!port) return;
    event.waitUntil(
      caches.keys().catch(() => []).then(allKeys => {
        port.postMessage({
          ok: allKeys.includes(CACHE_NAME),
          dataOk: allKeys.some(_isBundleName)
        });
      }).catch(err => {
        port.postMessage({ ok: false });
      })
    );
  }

  // 仅清除 books-* / bk-* 离线缓存，保留用户 localStorage 数据
  if (event.data.type === 'CLEAR_CACHE') {
    const port = event.ports && event.ports[0];
    event.waitUntil(
      caches.keys()
        .then(keys => Promise.all(
          keys.filter(k => k.startsWith('books-') || k.startsWith('bk-')).map(k => caches.delete(k))
        ))
        .then(() => { if (port) port.postMessage({ ok: true }); })
        .catch(err => { if (port) port.postMessage({ ok: false, error: err.message }); })
    );
  }
});
