/*
 * PWA 引导 Service Worker（极小、随部署根发布，不随应用壳改变）
 * 作用域：引导壳所在目录（部署在 /app/ 时 scope=/app/）
 * - /app/ 与 /app/index.html：引导页（cache-first）
 * - /app/run/ 及其静态资源：活动壳桶 cu-shell-<ver>（key https://shell.local/<path>）
 * - /shell/、/content/：不缓存，交给内容引擎
 */
'use strict';

var BOOT_CACHE = 'cu-boot-v1';
var SHELL_META_BUCKET = 'cu-shell-meta';
var SHELL_META_KEY = 'https://shell.local/__active__';
var BOOT_ASSETS = [
  './', './index.html', './boot.js', './boot.css', './shell-updater.js',
  './boot-meta.json', './offline.html',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(BOOT_CACHE).then(function (cache) {
      return Promise.all(BOOT_ASSETS.map(function (url) {
        return fetch(url).then(function (res) {
          if (res && res.ok) return cache.put(url, res);
        }).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

function shellKey(path) { return 'https://shell.local/' + String(path || '').replace(/^\/+/, ''); }

function rewriteManifest(hit) {
  if (!hit) return hit;
  return hit.clone().json().then(function (m) {
    m.start_url = './';
    m.scope = './';
    return new Response(JSON.stringify(m), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }).catch(function () { return hit; });
}

function activeBucket() {
  return caches.open(SHELL_META_BUCKET).then(function (cache) {
    return cache.match(SHELL_META_KEY);
  }).then(function (hit) {
    if (!hit) return '';
    return hit.json().then(function (meta) { return (meta && meta.bucket) || ''; });
  }).catch(function () { return ''; });
}

function fromBootCache(request) {
  return caches.open(BOOT_CACHE).then(function (cache) {
    return cache.match(request, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(request);
    });
  });
}

function serveShellIndex(request) {
  return activeBucket().then(function (bucket) {
    if (!bucket) return fromBootCache(new Request('./index.html'));
    return caches.open(bucket).then(function (cache) {
      return cache.match(shellKey('index.html'));
    }).then(function (hit) {
      if (hit) return hit;
      return fromBootCache(new Request('./index.html'));
    });
  }).catch(function () {
    return fromBootCache(new Request('./index.html'));
  });
}

function serveShellAsset(request, rel) {
  return activeBucket().then(function (bucket) {
    if (!bucket) return rootFallback(rel);
    return caches.open(bucket).then(function (cache) {
      return cache.match(shellKey(rel));
    }).then(function (hit) {
      if (!hit) return rootFallback(rel);
      return rel === 'manifest.json' ? rewriteManifest(hit) : hit;
    });
  }).catch(function () { return rootFallback(rel); });
}

/* 壳桶未命中的运行时数据（歌曲/简谱/圣经等旧路径）回退到站点根。
 * 引导根通常在 /app/，站点根在上一级，“../<rel>” 对根与子目录入口都成立。 */
function rootFallback(rel) {
  try {
    var target = new URL('../' + String(rel || '').replace(/^\/+/, ''), self.registration.scope);
    return fetch(new Request(target.href, { credentials: 'same-origin' })).then(function (res) {
      return rel === 'manifest.json' && res && res.ok ? rewriteManifest(res) : res;
    });
  } catch (e) {
    return fetch(rel);
  }
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  var scopePath = new URL(self.registration.scope).pathname;
  if (url.pathname.indexOf(scopePath) !== 0) return;
  var rel = url.pathname.slice(scopePath.length);
  if (rel.indexOf('shell/') === 0 || rel.indexOf('content/') === 0) return;

  if (request.mode === 'navigate') {
    if (rel === 'run' || rel === 'run/' || rel === 'run/index.html') {
      event.respondWith(serveShellIndex(request));
      return;
    }
    if (rel === '' || rel === 'index.html' || rel === 'offline.html') {
      event.respondWith(fromBootCache(request));
      return;
    }
    // 其余导航放行，避免影响同域其他路径
    return;
  }
  if (rel.indexOf('run/') === 0) {
    event.respondWith(serveShellAsset(request, rel.slice(4)));
    return;
  }
  event.respondWith(fromBootCache(request));
});
