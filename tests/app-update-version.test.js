'use strict';
/**
 * 包更弹窗「当前版本」取值测试（books 的 AppUpdate 拆分为 app-update/au-*.js 分片，这里加载 au-ui.js 分片）
 *
 * 背景：版本号 X.Y.Z 中 X.Y 是安装包基线、Z 是热更号。0.8.6 = 安装包 0.8.0 + 第 6 次热更。
 * 包更弹窗若只取 APK versionName（0.8.0），0.8.6 的用户会看到「当前版本 0.8.0」，
 * 误以为包更到 0.9.0 之前版本先退回去了。getCurrentApkVersion 应优先返回运行中的热更版本。
 */

const test = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const MODULE_PATH = join(__dirname, '..', 'src', 'static', 'js', 'app-update', 'au-ui.js');

function loadGetCurrentApkVersion(win, ls) {
  const code = readFileSync(MODULE_PATH, 'utf8');
  // 分片本身位于外层 IIFE 内，这里包一层函数取出 getCurrentApkVersion
  const factory = new Function('window', 'localStorage', 'document', code + '\nreturn getCurrentApkVersion;');
  return factory(win, ls, {});
}

function makeEnv(apkVersion) {
  const ls = { getItem: () => null, setItem: () => {} };
  const win = {
    Capacitor: { Plugins: { App: { getInfo: async () => ({ version: apkVersion, id: 'com.books.app' }) } } }
  };
  return { win: win, ls: ls };
}

test('当前版本：有热更时取运行中的热更版本（0.8.6），而不是安装包版本（0.8.0）', async () => {
  const env = makeEnv('0.8.0');
  env.win.CXHotUpdate = { getState: async () => ({ baseVersion: '0.8.0', baseLine: '0.8', activeVersion: '0.8.6' }) };
  const getCurrentApkVersion = loadGetCurrentApkVersion(env.win, env.ls);
  assert.strictEqual(await getCurrentApkVersion(), '0.8.6');
});

test('当前版本：无热更、热更版本为开发版标签、或没有热更引擎时退回安装包版本', async () => {
  const env = makeEnv('0.8.0');
  const getCurrentApkVersion = loadGetCurrentApkVersion(env.win, env.ls);

  env.win.CXHotUpdate = { getState: async () => ({ baseVersion: '0.8.0', activeVersion: '' }) };
  assert.strictEqual(await getCurrentApkVersion(), '0.8.0');

  env.win.CXHotUpdate = { getState: async () => ({ activeVersion: '0.9.1045-dev.3.abc12345' }) };
  assert.strictEqual(await getCurrentApkVersion(), '0.8.0', '开发版标签不参与正式版包更的版本比较');

  delete env.win.CXHotUpdate;
  assert.strictEqual(await getCurrentApkVersion(), '0.8.0', '无热更引擎时退回安装包版本');
});
