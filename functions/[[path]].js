// ── Pages Function: 服务端伪装拦截 ──
// 未验证访客：返回自包含伪装页（零外部资源引用），不触发任何 JS/CSS 请求
// 验证方式：URL 含 ?zzg 参数、或 Cookie bk_access=ok、或 App（APK/PWA）请求
// 放行例外（APK 更新 / PWA 安装需要）：version.json、changelog.json、config.json、*.apk、
// images/zanzhu-*（赞助二维码，App 内跨域拉取不带 Cookie）、sw.js、
// manifest.json 与 /icons/*（伪装页自身要能「添加到主屏幕」，iOS 会先去抓这两个）

const COOKIE_NAME = 'bk_access';
const COOKIE_VALUE = 'ok';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 年（秒）

// ── 服务端伪装总开关 ──
// 取值优先级：
//   1. 环境变量 BK_DISGUISE（Cloudflare Pages 项目设置 → 变量）：1/true/on/yes 开启，0/false/off 关闭
//   2. 构建产物 /bk-disguise.json（由 config.yaml 的 disguise_enabled 生成）
//   3. 默认关闭
// ★ 历史问题：disguise_enabled 之前只被注入到前端 window.BK_CONFIG，
//   服务端 Functions 完全不知道这个配置，导致「config.yaml 里关掉伪装页、线上仍返回伪装页」。
//   服务端必须独立读一次开关，否则前端配置永远盖不住这里。
const DISGUISE_DEFAULT = false;
let _disguiseFromAsset; // undefined=未读取，true/false=已读取（模块级缓存，避免每次请求都取一次）

async function isDisguiseEnabled(request, env) {
  const envVal = env && env.BK_DISGUISE;
  if (envVal !== undefined && envVal !== null && String(envVal).trim() !== '') {
    return /^(1|true|on|yes)$/i.test(String(envVal).trim());
  }
  if (_disguiseFromAsset !== undefined) return _disguiseFromAsset;
  try {
    if (env && env.ASSETS) {
      // ASSETS.fetch 直接命中静态资源，不会再次进入本 Function（无递归风险）
      const res = await env.ASSETS.fetch(new URL('/bk-disguise.json', request.url));
      if (res.ok) {
        const data = await res.json();
        if (typeof data.enabled === 'boolean') {
          _disguiseFromAsset = data.enabled;
          return _disguiseFromAsset;
        }
      }
    }
  } catch (e) {
    // 读取失败按默认值处理（宁可关闭伪装，也不要拦住所有人）
  }
  _disguiseFromAsset = DISGUISE_DEFAULT;
  return _disguiseFromAsset;
}

// 判断是否为 App（APK / PWA）请求
// 1. Capacitor WebView：origin 固定为 https://localhost（iOS 为 capacitor://localhost）
// 2. 自定义 header X-BK-Client：前端 App 环境下所有 CDN 数据请求携带；
//    普通浏览器页面不会设置该 header，App 在线下载书籍依赖 CDN，必须放行。
function isAppRequest(request) {
  const origin = request.headers.get('Origin') || '';
  if (origin === 'https://localhost'
    || origin === 'http://localhost'
    || origin.indexOf('capacitor://') === 0) {
    return true;
  }
  return request.headers.get('X-BK-Client') !== null;
}

// 判断是否已验证
function isVerified(request, url) {
  // 1. Cookie
  const cookie = request.headers.get('Cookie') || '';
  if (cookie.includes(COOKIE_NAME + '=' + COOKIE_VALUE)) return true;
  // 2. URL 参数 ?zzg
  if (url.searchParams.has('zzg')) return true;
  // 3. PWA 启动参数 ?bk_pwa=1 —— manifest.start_url 固定带它，
  //    保证「已安装的 PWA」每次冷启动都走已验证分支（即使 Cookie / Cache 被清空）。
  //    普通浏览器正常访问站点不会带这个参数，伪装页对访客仍然生效。
  if (url.searchParams.get('bk_pwa') === '1') return true;
  return false;
}

// 判断是否为放行例外（APK 更新检查需要跨域访问的资源）
function isExempt(path) {
  if (path === '/version.json') return true;
  if (path === '/changelog.json') return true;
  if (path === '/config.json') return true;
  if (path.endsWith('.apk')) return true;
  // 赞助二维码：App 内跨域拉取（不带 Cookie），探测与弹框加载都用
  if (path.startsWith('/images/zanzhu-')) return true;
  // ★ 伪装页也要能被「添加到主屏幕」成 PWA：
  //   iOS 添加主屏幕时会无视 Cookie 直接抓 manifest.json / apple-touch-icon，
  //   被拦成伪装页 HTML 就解析不出 start_url，装出来的只是旧地址的网页快捷方式，
  //   冷启动又落回伪装页。这两个只是应用名/图标等公开信息，可以放行。
  if (path === '/manifest.json') return true;
  if (path.startsWith('/icons/')) return true;
  // ★ Service Worker 脚本必须无条件放行：
  //   浏览器在注册/校验 SW 时不允许附加自定义 header（X-BK-Client 用不上），
  //   软更新（navigation 触发的 SW 检查）还可能早于页面 JS 写入 Cookie。
  //   一旦这里被拦截，SW 永远无法更新，PWA 就只能一直跑旧代码（表现为
  //   「点了更新没反应」，最后只能重装应用）。
  if (path === '/sw.js') return true;
  return false;
}

// 自包含伪装页 HTML（零外部引用，内联 CSS + JS）
const DISGUISE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0,viewport-fit=cover">
<meta name="theme-color" content="#F5F4F1">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="书报">
<title>书报</title>
<!-- 让从伪装页「添加到主屏幕」也能安装成 PWA：iOS 靠 manifest 的 start_url（带 ?bk_pwa=1）识别已安装应用 -->
<link rel="manifest" href="/manifest.json">
<link rel="apple-touch-icon" sizes="180x180" href="/icons/icon-180.png">
<link rel="icon" type="image/png" sizes="32x32" href="/icons/icon-32.png">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;background:#F5F4F1;color:#333;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;padding:40px 24px}
.icon{font-size:4em;margin-bottom:24px;cursor:default;user-select:none;-webkit-tap-highlight-color:transparent}
.title{font-size:1.25em;font-weight:600;color:#333;margin-bottom:12px}
.sub{font-size:0.875em;color:#999;text-align:center;line-height:1.7;max-width:280px}
</style>
</head>
<body>
<div class="icon" id="trigger">📦</div>
<div class="title" id="maintTitle">请下载 APK 离线使用</div>
<div class="sub" id="maintSub">请下载APK离线使用，在线版已不支持，请谅解</div>
<script>
(function(){
  // 已安装 PWA 冷启动兜底（iOS 主屏幕 / Android standalone）：
  // 旧版安装记录的 start_url 可能不带 ?bk_pwa=1，或 Cookie 被清空，
  // 服务端会先返回这张伪装页。此时在 standalone 环境下补写 Cookie，
  // 并跳到带 ?bk_pwa=1 的同一地址，服务端放行后即可加载真实应用。
  var isStandalone = window.navigator.standalone === true
    || !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  if(isStandalone){
    try{document.cookie='bk_access=ok;path=/;max-age=31536000;samesite=lax';}catch(e){}
    var search=window.location.search||'';
    if(search.indexOf('bk_pwa=1')===-1){
      var sep=search?'&':'?';
      window.location.replace(window.location.pathname+search+sep+'bk_pwa=1'+(window.location.hash||''));
      return;
    }
  }
  // iOS 文案适配
  var isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent)&&!window.MSStream;
  var icon=document.getElementById('trigger');
  var title=document.getElementById('maintTitle');
  var sub=document.getElementById('maintSub');
  if(isIOS){if(icon)icon.textContent='📲';if(title)title.textContent='添加到主屏幕';if(sub)sub.textContent='请发送到桌面缓存使用，在线版已不支持，请谅解';}
  else{if(icon)icon.textContent='📦';if(title)title.textContent='请下载 APK 离线使用';if(sub)sub.textContent='请下载APK离线使用，在线版已不支持，请谅解';}
  // 点击图标 20 次写 Cookie 放行
  var cnt=0,t=0;
  if(icon)icon.addEventListener('click',function(){
    clearTimeout(t);cnt++;
    if(cnt>=20){
      document.cookie='bk_access=ok;path=/;max-age=31536000;samesite=lax';
      location.reload();
    }else{t=setTimeout(function(){cnt=0;},999);}
  });
  // URL 带 ?zzg 参数时，页面已由服务端放行（Cookie 由服务端 Set-Cookie 写入）
})();
</script>
</body>
</html>`;

export async function onRequest(context) {
  const { request, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  // CORS 预检：App（PWA）跨域请求 CDN 时携带自定义 header，浏览器先发 OPTIONS。
  // 必须返回标准预检响应，否则浏览器拦截实际请求导致下载失败。
  if (request.method === 'OPTIONS') {
    const origin = request.headers.get('Origin') || '';
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': origin || '*',
        'Access-Control-Allow-Headers': 'X-BK-Client',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Vary': 'Origin',
      },
    });
  }

  // ── 伪装开关关闭：所有请求直接放行（含页面、sw.js、zl-data 数据）──
  // 必须在 Cookie/App/例外判定之前：开关关闭时不产生任何拦截副作用。
  if (!(await isDisguiseEnabled(request, context.env))) {
    return next();
  }

  // 已验证访客：全部放行，并刷新 Cookie（延长有效期）
  if (isVerified(request, url)) {
    const response = await next();
    // 若来自 URL 参数验证（无 Cookie），写 Cookie 持久化
    const cookie = request.headers.get('Cookie') || '';
    if (!cookie.includes(COOKIE_NAME + '=' + COOKIE_VALUE)) {
      const newHeaders = new Headers(response.headers);
      newHeaders.append(
        'Set-Cookie',
        `${COOKIE_NAME}=${COOKIE_VALUE}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax`
      );
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      });
    }
    return response;
  }

  // App（APK / PWA）请求：在线下载书籍依赖 CDN，直接放行
  if (isAppRequest(request)) {
    return next();
  }

  // 未验证访客：放行例外资源（APK 更新检查需要跨域）
  if (isExempt(path)) {
    return next();
  }

  // 其余所有请求（含 / 和 JS/CSS/JSON 等）：直接返回自包含伪装页
  // 零外部引用 → 浏览器不会发起任何额外请求
  return new Response(DISGUISE_HTML, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
    },
  });
}
