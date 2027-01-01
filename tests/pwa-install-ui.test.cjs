'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const read = file => require('node:fs').readFileSync(path.join(__dirname, '../src/static', file), 'utf8');
const html = read('index.html');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes('function initPwaInstall'));
assert.ok(script && script.index < html.indexOf('<link rel="manifest"'));

function boot(mode = '') {
  const events = {}, button = { style: {} }, messages = [];
  const window = {
    location: { protocol: 'https:' },
    matchMedia: query => ({ matches: query === '(display-mode: ' + mode + ')' }),
    addEventListener: (type, fn) => { events[type] = fn; }
  };
  const navigator = { userAgent: '' };
  const document = { documentElement: { classList: { contains: () => false } }, getElementById: () => button };
  vm.runInNewContext(script[1], { window, navigator, document });
  const app = window.BK;
  app.openDialog = opts => { messages.push(opts.html); };
  return { app, events, button, messages, window, navigator, document };
}

test('独立窗口、原生和伪装页面不显示安装入口；网页全屏不是独立窗口', () => {
  for (const mode of ['standalone', 'minimal-ui', 'fullscreen']) assert.equal(boot(mode).app.canInstallPWA(), false);
  const ctx = boot('fullscreen');
  ctx.document.fullscreenElement = {};
  assert.equal(ctx.app.canInstallPWA(), true);
  ctx.navigator.standalone = true;
  assert.equal(ctx.app.canInstallPWA(), false);
  ctx.navigator.standalone = false;
  ctx.window.Capacitor = { isNativePlatform: () => true };
  assert.equal(ctx.app.canInstallPWA(), false);
  delete ctx.window.Capacitor;
  ctx.document.documentElement.classList.contains = c => c === 'bk-disguise';
  assert.equal(ctx.app.canInstallPWA(), false);
});

test('未收到提示或提示失败时提供安装指引，支持桌面 UA 的 iPad', async () => {
  const { app, events, messages, navigator } = boot();
  app.installPWA();
  assert.match(messages.pop(), /浏览器菜单/);
  Object.assign(navigator, { platform: 'MacIntel', maxTouchPoints: 5 });
  app.installPWA();
  assert.match(messages.pop(), /Safari.*分享.*添加到主屏幕/);
  events.beforeinstallprompt({ preventDefault() {}, prompt: () => Promise.reject(new Error('expired')) });
  app.installPWA();
  await new Promise(setImmediate);
  assert.match(messages.pop(), /分享/);
});

test('提示仅消费一次，取消后可再次接收；安装完成后重开不再显示', async () => {
  const { app, events, button, messages } = boot();
  let calls = 0, captured = 0;
  const offer = () => events.beforeinstallprompt({ preventDefault() { captured++; }, prompt() { calls++; },
    userChoice: Promise.resolve({ outcome: 'dismissed' }) });
  offer();
  app.installPWA();
  app.installPWA();
  assert.equal(calls, 1);
  assert.equal(messages.length, 0);
  await new Promise(setImmediate);
  app.installPWA();
  assert.equal(messages.length, 1);
  offer();
  app.installPWA();
  assert.equal(calls, 2);
  events.appinstalled();
  offer();
  assert.equal(captured, 2);
  assert.equal(button.style.display, 'none');
  assert.equal(app.canInstallPWA(), false);
});

test('延迟加载的横幅与「我的」共享提示，任一入口消费时立即收起横幅', async () => {
  const { app, events, window, document } = boot();
  const clicks = {};
  let calls = 0;
  const banner = { style: {}, setAttribute() {}, querySelector: selector => ({
    addEventListener(type, fn) { clicks[selector] = fn; }
  }) };
  document.createElement = () => banner;
  document.body = { appendChild() {}, classList: { add() {}, remove() {} } };
  const offer = () => events.beforeinstallprompt({ preventDefault() {}, prompt() { calls++; } });
  offer();
  vm.runInNewContext(read('js/pwa-banner.js'), { window, document });
  assert.equal(banner.style.display, 'flex');
  app.installPWA();
  assert.equal(banner.style.display, 'none');
  await new Promise(setImmediate);
  clicks['.bk-pwa-banner-install']();
  assert.equal(calls, 1);
  offer();
  clicks['.bk-pwa-banner-install']();
  assert.equal(calls, 2);
  assert.equal(banner.style.display, 'none');
});
