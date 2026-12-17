'use strict';
/**
 * 服务端伪装拦截 × PWA 安装 放行规则回归测试
 *
 * 被测：functions/[[path]].js（Cloudflare Pages Function）
 *
 * 必须放行的请求（否则 PWA 安装/更新会坏）：
 *  1) /sw.js —— 浏览器注册/软更新 SW 时无法附加自定义 header，可能也没有 Cookie
 *  2) /version.json、/changelog.json、/config.json、*.apk —— App 更新检查
 *  3) PWA 冷启动 /?bk_pwa=1（manifest.start_url 自带），即使 Cookie 被清空
 *  4) 任意带 X-BK-Client 的请求 —— 页面安装（pwa）、SW 迁移预缓存（sw）、CDN 数据
 *  5) 已验证访客（Cookie bk_access=ok / ?zzg）
 *  6) /manifest.json、/icons/* —— 伪装页自身要能「添加到主屏幕」（iOS 会先抓取）
 *
 * 必须拦截的请求（伪装页对外仍然有效）：
 *  - 无任何凭据的 /、/index.html、/js/*.js
 *
 * 动因：v5 起应用资源改由页面进度条安装（上一版是 SW 预缓存），
 *       需要确认伪装页开启时安装/更新链路仍然通。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');

const FN_PATH = join(__dirname, '..', '..', 'functions', '[[path]].js');

/** 加载 Pages Function，返回 onRequest 与调用工具 */
function loadFunction(disguiseEnabled) {
  const src = readFileSync(FN_PATH, 'utf8').replace('export async function onRequest', 'async function onRequest');
  const sandbox = { console, URL, Headers, Response, Promise, JSON, RegExp, String, Boolean };
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;globalThis.__onRequest = onRequest;', sandbox);
  const onRequest = sandbox.__onRequest;

  return async function call(url, headers, method) {
    let nextCalled = false;
    const req = new Request(url, { method: method || 'GET', headers: headers || {} });
    const ctx = {
      request: req,
      env: {
        ASSETS: {
          fetch: async () => ({
            ok: true,
            json: async () => ({ enabled: disguiseEnabled }),
          }),
        },
      },
      next: async () => {
        nextCalled = true;
        return new Response('APP', { status: 200, headers: { 'Content-Type': 'text/html' } });
      },
    };
    const res = await onRequest(ctx);
    const body = await res.text();
    return {
      passed: nextCalled,
      status: res.status,
      body,
      isDisguise: body.indexOf('请下载APK离线使用') !== -1 || body.indexOf('请发送到桌面缓存使用') !== -1,
      setCookie: (res.headers.get('set-cookie') || '') || null,
    };
  };
}

describe('伪装页关闭：全部放行', () => {
  test('无任何凭据也直接放行（不产生拦截副作用）', async () => {
    const call = loadFunction(false);
    for (const u of ['https://x.test/', 'https://x.test/index.html', 'https://x.test/js/router.js']) {
      const r = await call(u);
      assert.equal(r.passed, true, u);
      assert.equal(r.isDisguise, false);
    }
  });
});

describe('伪装页开启：PWA 安装/更新必须能拿到资源', () => {
  test('/sw.js 无凭据也放行（注册/软更新无法带 header，可能没有 Cookie）', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/sw.js');
    assert.equal(r.passed, true);
  });

  test('PWA 冷启动 ?bk_pwa=1 放行并补写 Cookie', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/?bk_pwa=1');
    assert.equal(r.passed, true, 'manifest.start_url 必须能通过伪装拦截');
    assert.match(String(r.setCookie), /bk_access=ok/);
  });

  test('X-BK-Client: pwa（页面进度条安装）放行', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/js/router.js', { 'X-BK-Client': 'pwa' });
    assert.equal(r.passed, true);
  });

  test('X-BK-Client: sw（SW 一次性迁移整包下载）放行', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/js/router.js', { 'X-BK-Client': 'sw' });
    assert.equal(r.passed, true);
  });

  test('已验证 Cookie 放行', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/js/router.js', { Cookie: 'bk_access=ok' });
    assert.equal(r.passed, true);
  });

  test('?zzg 放行并写 Cookie（首次进入后安装所需）', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/?zzg');
    assert.equal(r.passed, true);
    assert.match(String(r.setCookie), /bk_access=ok/);
  });

  test('更新检查文件与 APK 放行', async () => {
    const call = loadFunction(true);
    for (const u of ['https://x.test/version.json', 'https://x.test/changelog.json', 'https://x.test/config.json', 'https://x.test/Books-v1.0.0.apk']) {
      assert.equal((await call(u)).passed, true, u);
    }
  });

  test('伪装页安装 PWA 所需的 manifest 与图标放行', async () => {
    const call = loadFunction(true);
    for (const u of ['https://x.test/manifest.json', 'https://x.test/icons/icon-180.png', 'https://x.test/icons/icon-192.png']) {
      const r = await call(u);
      assert.equal(r.passed, true, u);
      assert.equal(r.isDisguise, false, u);
    }
  });
});

describe('伪装页开启：未验证访客仍被拦截', () => {
  test('首页 / 脚本 无凭据 → 返回自包含伪装页', async () => {
    const call = loadFunction(true);
    for (const u of ['https://x.test/', 'https://x.test/index.html', 'https://x.test/js/router.js']) {
      const r = await call(u);
      assert.equal(r.passed, false, u);
      assert.equal(r.isDisguise, true, u);
    }
  });

  test('伪装页自身可「添加到主屏幕」，并带 standalone 冷启动自愈脚本', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/');
    assert.equal(r.passed, false);
    assert.match(r.body, /<link rel="manifest" href="\/manifest\.json">/);
    assert.match(r.body, /name="apple-mobile-web-app-capable" content="yes"/);
    assert.match(r.body, /name="apple-mobile-web-app-title" content="书报"/);
    assert.match(r.body, /apple-touch-icon/);
    assert.match(r.body, /navigator\.standalone/);
    assert.match(r.body, /bk_pwa=1/);
    assert.match(r.body, /bk_access=ok/);
  });

  test('OPTIONS 预检返回 204 且允许 X-BK-Client', async () => {
    const call = loadFunction(true);
    const r = await call('https://x.test/js/router.js', { 'Origin': 'https://x.test' }, 'OPTIONS');
    assert.equal(r.status, 204);
    assert.equal(r.passed, false, '预检不应透传到静态资源');
  });
});
