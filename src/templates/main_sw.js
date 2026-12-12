/**
 * Service Worker for 书报 - 电子书阅读应用
 * App 版本: {{APP_VERSION}}
 * Build: {{BUILD_ID}}
 *
 * 缓存策略（v4，数据桶版本化 + 静态桶固定名）：
 *  - CACHE_NAME 固定为 'bk-main'，不带版本号（SW 运行时缓存：cache.put 覆盖更新）
 *  - 数据缓存桶由页面 pwaCache 管理（bk-data-{version} 切换桶方案），SW 不参与其生命周期
 *  - SW activate 零清理：不删除任何缓存（含旧版数据桶），只做 clients.claim() 接管页面
 *  - SW 字节变化检测由每次构建注入的 Build ID 驱动
 *  - 核心资源（HTML/JS/CSS/图标）安装时预缓存到 bk-main
 *  - 书籍 JSON 数据由 data-manager.js 通过 localforage 管理，SW 不介入
 *  - data CDN 索引文件（books-index.json / manifest.json）使用 stale-while-revalidate
 *  - 版本检测文件（version.json）始终走网络
 */

const CACHE_NAME = 'bk-main';
const DATA_CACHE_PREFIX = 'bk-data-';

const CONFIG = {
  TIMEOUT: 5000,
  CACHEABLE_TYPES: ['basic', 'cors']
};

// 首屏启动必需资源（无 defer 的阻塞脚本 + 首屏 CSS + 启动 Vendor + 图标），
// 保证首次进入不白屏。应用完整资源清单则在每次 SW 更新时刷新。
// ⚠ 此列表须为 index.html 中 __bkCoreUrls 的子集，构建时会校验。
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  // JS（无 defer 的阻塞启动脚本：数据层 + 渲染链 + 导航）
  './js/back-stack.js',
  './js/data-manager/dm-shared.js',
  './js/data-manager/dm-storage.js',
  './js/data-manager/dm-index.js',
  './js/data-manager/dm-download.js',
  './js/data-manager/dm-book-ops.js',
  './js/data-manager/dm-api.js',
  './js/background-download.js',
  './js/renderer/renderer-shared.js',
  './js/renderer/renderer-utils.js',
  './js/renderer/renderer-data.js',
  './js/renderer/renderer-progress.js',
  './js/renderer/renderer-content.js',
  './js/renderer/renderer-carousel.js',
  './js/renderer/renderer-city-helpers.js',
  './js/renderer/renderer-toc-drawer.js',
  './js/renderer/renderer-shelf.js',
  './js/renderer/renderer-city.js',
  './js/renderer/renderer-api.js',
  './js/shelf.js',
  './js/bible-books-meta.js',
  './js/ref-parser.js',
  './js/ref-detector.js',
  './js/router.js',
  './js/remote-config.js',
  './js/webdav-presets.js',
  './js/theme-toggle.js',
  './js/speech.js',
  './js/nav-stack/nav-back.js',
  './js/nav-stack/nav-float-bar.js',
  './js/image-utils.js',
  './js/app-lifecycle.js',
  // Vendor（启动必须，无 defer）
  './vendor/localforage.min.js',
  // CSS（首屏布局必需）
  './css/style/css-variables.css',
  './css/style/css-base.css',
  './css/style/css-toc-drawer.css',
  './css/style/css-settings.css',
  './css/style/css-reader.css',
  './css/style/css-epub.css',
  './css/style/css-reader-views.css',
  './css/style/css-highlight.css',
  './css/style/css-popups.css',
  './css/style/css-navigation.css',
  './css/style/css-shelf.css',
  './css/style/css-drawers.css',
  './css/style/css-responsive.css',
  // 图标
  './icons/icon-120.png',
  './icons/icon-152.png',
  './icons/icon-16.png',
  './icons/icon-167.png',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-32.png',
  './icons/icon-512.png',
  './icons/icon.png'
];

// 页面完整资源清单由构建脚本从 index.html 注入。
// SW 更新时刷新固定名缓存，避免旧 bk-main 条目遮挡新版数据桶。
const APP_CORE_URLS = [/* __APP_CORE_URLS__ */];

// vendor/cmaps + vendor/standard_fonts 的文件列表由构建脚本扫描并注入。
// 独立于应用资源清单预缓存，失败不阻塞 SW 安装。
// 确保首次离线打开中文 PDF 时 CJK 字体映射和标准字体可用。
const VENDOR_CMAP_FONT_URLS = [/* __VENDOR_PRECACHE_URLS__ */];

// --------------------------------------------------------------------------
// 1. 生命周期
// --------------------------------------------------------------------------

// 允许返回 text/html 的 URL（应用页面本体）；其余资源若返回 HTML 就是伪装页
const HTML_OK_URLS = ['./', './index.html'];

async function cacheUrls(cache, urls) {
  const batchSize = 6;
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
        console.warn('[SW] Cache refresh failed:', url, e);
      }
    }));
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(CACHE_NAME);
        const appUrls = Array.from(new Set(PRECACHE_URLS.concat(APP_CORE_URLS)));
        await cacheUrls(cache, appUrls);
        // vendor 列表与 APP_CORE_URLS 存在重叠（9 个 KaTeX woff2 两边都登记），
        // 去重后再抓，避免每次安装/更新把它们用 cache:'reload' 重下两遍。
        const vendorUrls = VENDOR_CMAP_FONT_URLS.filter(url => appUrls.indexOf(url) === -1);
        await cacheUrls(cache, vendorUrls);
      } catch (e) {
        // 预缓存失败不阻塞安装（部分资源可能暂时不可用）
      }
      // 快速激活：install 完成后立即 skipWaiting，让新版 SW 尽快接管页面
      // 缓存版本管理由页面 pwaCache 切换桶方案控制，SW 不参与
      self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', event => {
  // SW 只管缓存读写，不负责版本管理。
  // 旧缓存清理由应用层 cacheAllBooks 的"先建后删"流程控制，
  // SW activate 不删任何缓存，避免升级中途退出导致离线失效。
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

/**
 * stale-while-revalidate：先返回缓存，同时后台更新缓存
 * 缓存操作使用不含 query string 的 URL，避免 DataManager 的 ?t= 时间戳导致缓存不命中
 * ★ 伪装页污染防御：缓存命中但内容为伪装页 HTML 时丢弃，走网络取真实内容
 */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cacheUrl = request.url.replace(/\?.*$/, '');
  const cached = await cache.match(cacheUrl);
  const cachedPolluted = cached ? await _isDisguiseHtml(cached) : false;

  const fetchPromise = fetch(request).then(async response => {
    // 伪装页（HTML）绝不写入缓存，防止污染扩散
    if (response && response.status === 200 && !(await _isDisguiseHtml(response))) {
      // 用不含 query 的 URL 写缓存，确保下次匹配命中
      cache.put(cacheUrl, response.clone()).catch(() => {});
    }
    return response;
  }).catch(() => {
    // 网络失败：仅当缓存有效（非污染）时降级，否则抛错
    if (cached && !cachedPolluted) return cached;
    throw new Error('网络失败且无有效缓存');
  });

  // 如果有有效缓存，立即返回并后台更新；否则等待网络
  if (cached && !cachedPolluted) {
    fetchPromise.catch(() => {}); // 忽略后台更新错误
    return cached;
  }
  return fetchPromise;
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

    const normalizedUrl = normalizeUrl(request.url);

    // ── 安装/更新时 cacheAllBooks 使用 cache:'no-cache' 发起请求，───
    // 由页面侧显式调用 cache.put 管理，SW 不再介入，避免双重写缓存竞争。
    // 必须最先检查：否则 zl-data 索引请求会被 isDataCDN 分支拦截走
    // staleWhileRevalidate，导致页面侧把旧缓存写进新数据桶。
    // ★ 但「导航」请求必须排除：Chrome 的下拉刷新 / location.reload()
    //   其 Request.cache 同样是 'no-cache'，若一并放行，离线刷新会直接
    //   ERR_INTERNET_DISCONNECTED（SW 缓存明明有页面也用不上）。
    if (request.cache === 'no-cache' && request.mode !== 'navigate') return;

    // ── data CDN 请求处理 ─────────────────────────────────────────────
    // 书籍数据由 data-manager.js 通过 localforage 管理，SW 仅在索引层面提供缓存加速
    if (isDataCDN(request.url)) {
      event.respondWith((async () => {
        try {
          const url = new URL(request.url);
          // books-index.json、manifest.json：stale-while-revalidate，确保索引尽量最新
          if (url.pathname.endsWith('books-index.json') || url.pathname.endsWith('manifest.json')) {
            return await staleWhileRevalidate(request, CACHE_NAME);
          }
          // 其他 CDN 请求（书籍 JSON 等）：不缓存，直接透传给 data-manager.js 处理
          return await fetch(request);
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

    // ── 默认策略：缓存优先，未命中则网络取并写缓存 ──────────────────
    event.respondWith((async () => {
      try {
        // 1. 缓存优先 (尝试原始 URL 和规范化 URL)
        //    ★ 伪装页污染防御：缓存命中但为伪装页 HTML 时丢弃，走网络取真实内容
        let cached = await caches.match(request) || await caches.match(normalizedUrl);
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
          dataOk: allKeys.some(k => k.indexOf(DATA_CACHE_PREFIX) === 0)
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
