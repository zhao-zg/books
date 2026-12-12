/*!
 * open-file-handler.test.js — 外部文件打开处理测试
 *
 * 覆盖微信"打开方式"/文件管理器 ACTION_VIEW 链路中的
 * 绝对路径 → 缓存相对路径转换（修复 Capacitor Filesystem
 * 对无 scheme 绝对路径 readFile 时 native 层 NPE 闪退）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src', 'static', 'js', 'open-file-handler.js');

function loadModule(options) {
  options = options || {};
  const code = fs.readFileSync(SRC, 'utf8');
  const appUrlOpenCallbacks = [];
  const sandbox = {
    window: {},
    document: { readyState: 'complete', addEventListener: function () {} },
    console: { log: function () {}, warn: function () {}, error: function () {} },
    setTimeout: function () { return 0; },
    clearTimeout: function () {}
  };
  if (options.native) {
    sandbox.window.Capacitor = {
      isNativePlatform: function () { return true; },
      Plugins: {
        Filesystem: options.filesystem,
        App: {
          addListener: function (event, cb) {
            if (event === 'appUrlOpen') appUrlOpenCallbacks.push(cb);
          }
        }
      }
    };
  }
  if (options.importManager) {
    sandbox.window.ImportManager = options.importManager;
  }
  vm.createContext(sandbox);
  return { sandbox: sandbox, appUrlOpenCallbacks: appUrlOpenCallbacks };
}

// toCacheRelativePath 未直接导出，通过 handle → importFromPath 的
// readFile 参数间接验证（mock Capacitor.Plugins.Filesystem 捕获参数）
function captureReadFileOptions(filePath, fileName, ext) {
  const { sandbox } = loadModule();
  const captured = [];
  sandbox.window.Capacitor = {
    isNativePlatform: function () { return true; },
    Plugins: {
      Filesystem: {
        readFile: function (options) {
          captured.push(options);
          return Promise.resolve({ data: 'ZGF0YQ==' });
        }
      }
    }
  };
  // Capacitor 就绪后再执行模块源码（init 在加载时同步运行）
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);
  const BKOpenFile = sandbox.window.BKOpenFile;
  assert.ok(BKOpenFile, 'BKOpenFile 应已暴露');
  BKOpenFile.handle(JSON.stringify({ path: filePath, name: fileName || ('file.' + ext) }));
  // importFromPath → readFile 为同步发起（Promise 链异步 resolve）
  return captured;
}

test('修复合集：绝对路径 readFile 必须转缓存相对路径 + directory=CACHE（防 native NPE 闪退）', async (t) => {
  await t.test('典型 MainActivity 缓存路径（/cache/open_file/xxx.epub）', () => {
    const opts = captureReadFileOptions(
      '/data/user/0/com.books.app/cache/open_file/生命课程.epub',
      '生命课程.epub'
    );
    assert.strictEqual(opts.length, 1);
    assert.strictEqual(opts[0].path, 'open_file/生命课程.epub');
    assert.strictEqual(opts[0].directory, 'CACHE');
    assert.strictEqual(opts[0].encoding, undefined, 'binary 读取不应带 encoding');
  });

  await t.test('文本文件路径（/cache/open_file/xxx.txt）→ utf8', () => {
    const opts = captureReadFileOptions(
      '/data/user/0/com.books.app/cache/open_file/note.txt',
      'note.txt'
    );
    assert.strictEqual(opts[0].path, 'open_file/note.txt');
    assert.strictEqual(opts[0].directory, 'CACHE');
    assert.strictEqual(opts[0].encoding, 'utf8');
  });

  await t.test('文件名含多个 .cache/ 片段时取最后一段', () => {
    const opts = captureReadFileOptions(
      '/data/user/0/com.books.app/cache/dir/cache/open_file/a.epub',
      'a.epub'
    );
    assert.strictEqual(opts[0].path, 'open_file/a.epub');
  });

  await t.test('不含 /cache/ 的路径按原样读取（不指定 directory）', () => {
    const opts = captureReadFileOptions('/sdcard/Download/book.epub', 'book.epub');
    assert.strictEqual(opts[0].path, '/sdcard/Download/book.epub');
    assert.strictEqual(opts[0].directory, undefined);
  });
});

// ── handleUri（appUrlOpen 链路）文件名提取 ─────────────────────────────────
// SAF content URI 尾段是百分号编码的完整存储路径，必须解码并取真实文件名，
// 否则编码串会直接写进书名（书架/目录面板显示 primary%3ADocuments%2F… 乱码路径）。
function captureUriImport(uri) {
  const readFileCalls = [];
  const importCalls = [];
  const { sandbox, appUrlOpenCallbacks } = loadModule({
    native: true,
    filesystem: {
      readFile: function (options) {
        readFileCalls.push(options);
        return Promise.resolve({ data: 'ZGF0YQ==' });
      }
    },
    importManager: {
      importFromBuffer: function (info) {
        importCalls.push(info);
        return Promise.resolve({ title: info.name, chapters: [{ number: 1, title: 'x', content: [] }] });
      }
    }
  });
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);
  assert.ok(appUrlOpenCallbacks.length >= 1, 'appUrlOpen 监听器应已注册');
  // 触发 appUrlOpen（与 Capacitor 派发 content:// URI 的行为一致）
  for (const cb of appUrlOpenCallbacks) cb({ url: uri });
  return new Promise((resolve) => setTimeout(() => resolve({ readFileCalls, importCalls }), 0));
}

test('修复合集：appUrlOpen（handleUri）从 URI 提取文件名必须解码并取真实文件名', async (t) => {
  await t.test('SAF document URI 尾段为编码完整路径 → 解码后取 basename', async () => {
    const { readFileCalls, importCalls } = await captureUriImport(
      'content://com.android.externalstorage.documents/document/primary%3ADocuments%2F%E8%AF%BE%E7%A8%8B%E8%B5%84%E6%96%99%2F1123%20%E4%B9%A6%E6%88%BF'
    );
    // 读取仍用原始 content URI（不解码、不改写）
    assert.strictEqual(readFileCalls.length, 1);
    assert.strictEqual(readFileCalls[0].path,
      'content://com.android.externalstorage.documents/document/primary%3ADocuments%2F%E8%AF%BE%E7%A8%8B%E8%B5%84%E6%96%99%2F1123%20%E4%B9%A6%E6%88%BF');
    assert.strictEqual(readFileCalls[0].encoding, 'utf8', '无扩展名兜底按文本读取');
    // 书名 = 解码后的真实文件名（不再包含 primary: 存储前缀与目录层级、不再是编码串）
    assert.strictEqual(importCalls.length, 1);
    assert.strictEqual(importCalls[0].name, '1123 书房');
  });

  await t.test('SAF document URI 带扩展名 → 解码 basename 且按二进制（epub）读取', async () => {
    const { readFileCalls, importCalls } = await captureUriImport(
      'content://com.android.externalstorage.documents/document/primary%3ADownload%2F%E5%9C%A3%E7%BB%8F%E7%BA%B2%E9%A2%86.epub'
    );
    assert.strictEqual(readFileCalls[0].encoding, undefined, 'epub 二进制读取不应带 encoding');
    assert.strictEqual(importCalls[0].name, '圣经纲领.epub');
  });

  await t.test('file:// URI 中的编码空格 → 解码', async () => {
    const { importCalls } = await captureUriImport(
      'file:///storage/emulated/0/Documents/%E8%AF%BE%E7%A8%8B%20%E7%BA%B2%E7%9B%AE.txt'
    );
    assert.strictEqual(importCalls[0].name, '课程 纲目.txt');
  });

  await t.test('普通已解码 URI 尾段 → 行为不变', async () => {
    const { importCalls } = await captureUriImport(
      'content://com.android.externalstorage.documents/document/simple.txt'
    );
    assert.strictEqual(importCalls[0].name, 'simple.txt');
  });

  await t.test('非法百分号编码尾段 → 降级保持原样（不抛异常）', async () => {
    const { importCalls } = await captureUriImport(
      'content://com.example.provider/document/100%ZZ%20bad'
    );
    assert.strictEqual(importCalls[0].name, '100%ZZ%20bad');
  });

  await t.test('尾段含 query 参数 → 不把 query 带进文件名', async () => {
    const { importCalls } = await captureUriImport(
      'content://com.example.provider/document/report.txt?token=abc'
    );
    assert.strictEqual(importCalls[0].name, 'report.txt');
  });
});
