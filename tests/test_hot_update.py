#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""热更启动壳产物验收测试。

校验当前仓库构建出的 output-boot/ 满足设计约束：
- 仅含启动壳白名单文件（种子包单列）；
- 未压缩总体积 ≤100KB、gzip ≤40KB（种子包不计入）；
- boot-meta.json 记录 seedShellVersion / seedDataVersion，且种子包内
  `shell/manifest.json` 引用的 shellVersion 与 meta 一致；
- output/shell 与 output/content 的 release.json 存在且版本哈希一致；
- 若存在 output/app/，其中不含种子包。
运行：python tests/test_hot_update.py
未构建（无 output-boot）时跳过并返回 0。
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOOT = os.path.join(ROOT, 'output-boot')
OUT = os.path.join(ROOT, 'output')
BOOT_WHITELIST = {
    'index.html', 'boot.js', 'boot.css', 'shell-updater.js',
    'sw.js', 'boot-meta.json', 'boot-guard.js', 'offline.html',
}
SEED_WHITELIST = {'seed-shell.zip', 'seed-content.zip'}


def _read_json(path: str):
    with open(path, 'r', encoding='utf-8') as f:
        return json.load(f)


def _sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def _load_content_manifest():
    scripts_dir = os.path.join(ROOT, 'scripts')
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import content_manifest
    return content_manifest


class SyncTest(unittest.TestCase):
    def test_shared_files_in_sync(self):
        script = os.path.join(ROOT, 'scripts', 'check_hot_update_sync.py')
        proc = subprocess.run([sys.executable, script], capture_output=True,
                              text=True, encoding='utf-8', errors='replace')
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


@unittest.skipUnless(os.path.isdir(BOOT), '未构建 output-boot，跳过')
class BootShellTest(unittest.TestCase):
    def test_whitelist_only(self):
        names = {n for n in os.listdir(BOOT)
                 if os.path.isfile(os.path.join(BOOT, n))}
        self.assertTrue(names <= (BOOT_WHITELIST | SEED_WHITELIST),
                        f'出现白名单外文件: {names - BOOT_WHITELIST - SEED_WHITELIST}')
        for required in ('index.html', 'boot.js', 'boot.css', 'shell-updater.js',
                         'boot-meta.json', 'seed-shell.zip', 'seed-content.zip'):
            self.assertIn(required, names)

    def test_size_budget(self):
        total = 0
        gz = 0
        for name in os.listdir(BOOT):
            if name in SEED_WHITELIST:
                continue
            path = os.path.join(BOOT, name)
            if not os.path.isfile(path):
                continue
            with open(path, 'rb') as f:
                data = f.read()
            total += len(data)
            gz += len(gzip.compress(data, compresslevel=9))
        self.assertLessEqual(total, 100 * 1024, f'启动壳未压缩超预算: {total}')
        self.assertLessEqual(gz, 40 * 1024, f'启动壳 gzip 超预算: {gz}')

    def test_seed_hashes_and_meta(self):
        meta = _read_json(os.path.join(BOOT, 'boot-meta.json'))
        for key, file_key in (('seedShell', 'seed-shell.zip'),
                              ('seedContent', 'seed-content.zip')):
            info = meta.get(key) or {}
            self.assertEqual(info.get('file'), file_key)
            path = os.path.join(BOOT, file_key)
            self.assertEqual(_sha256(path), info.get('sha256'))
            self.assertEqual(os.path.getsize(path), info.get('size'))
        manifest = _read_json(os.path.join(OUT, 'shell', 'manifest.json'))
        self.assertEqual(manifest.get('shellVersion'), meta.get('seedShellVersion'))
        with zipfile.ZipFile(os.path.join(BOOT, 'seed-shell.zip')) as zf:
            names = zf.namelist()
            self.assertIn('index.html', names)
            self.assertFalse(any(n.startswith('content/') or n in ('songs/index.json',)
                                 for n in names), '种子壳不应包含内容目录')
        self.assertIn('seedDataVersion', meta)

    def test_release_consistency(self):
        shell_release = _read_json(os.path.join(OUT, 'shell', 'release.json'))
        content_release = _read_json(os.path.join(OUT, 'content', 'release.json'))
        meta = _read_json(os.path.join(BOOT, 'boot-meta.json'))
        self.assertEqual(shell_release.get('shellVersion'), meta.get('seedShellVersion'))
        self.assertEqual(content_release.get('dataVersion'), meta.get('seedDataVersion'))
        pack = shell_release.get('pack') or {}
        pack_path = os.path.join(OUT, pack.get('file', ''))
        self.assertTrue(os.path.isfile(pack_path), f'缺少应用壳包: {pack_path}')
        self.assertEqual(_sha256(pack_path), meta['seedShell']['sha256'])

    def test_web_output_has_no_seed_zip_and_single_pack(self):
        self.assertFalse(os.path.isfile(os.path.join(OUT, 'content', 'seed-content.zip')),
                         'Web 部署目录不应含内容种子包')
        packs_dir = os.path.join(OUT, 'shell', 'packs')
        if os.path.isdir(packs_dir):
            packs = [n for n in os.listdir(packs_dir) if n.endswith('.zip')]
            self.assertEqual(len(packs), 1, f'壳包应只保留当前版本: {packs}')

    def test_content_packs_present_and_hashed(self):
        manifest = _read_json(os.path.join(OUT, 'content', 'manifest.json'))
        packs = manifest.get('packs') or []
        self.assertTrue(packs, '内容分组达到阈值时应生成整包 manifest.packs')
        pack = packs[0]
        shard = next(s for s in manifest['shards'] if s['group'] == pack['group'])
        self.assertEqual(pack['count'], shard['count'])
        self.assertLess(pack['size'], shard['totalSize'], '整包应小于该组逐文件总字节')
        pack_path = os.path.join(OUT, 'content', pack['file'])
        self.assertTrue(os.path.isfile(pack_path), f'缺少内容整包: {pack_path}')
        self.assertEqual(_sha256(pack_path), pack['sha256'])
        self.assertEqual(os.path.getsize(pack_path), pack['size'])
        shard_items = _read_json(os.path.join(OUT, 'content', shard['file']))['items']
        with zipfile.ZipFile(pack_path) as zf:
            self.assertEqual(set(zf.namelist()), {i['file'] for i in shard_items})

    def test_web_boot_root_has_no_seeds(self):
        web_boot = os.path.join(OUT, 'app')
        if not os.path.isdir(web_boot):
            return
        names = {n for n in os.listdir(web_boot)
                 if os.path.isfile(os.path.join(web_boot, n))}
        self.assertTrue(names <= BOOT_WHITELIST, f'PWA 引导根含多余文件: {names - BOOT_WHITELIST}')
        self.assertNotIn('seed-shell.zip', names)
        self.assertNotIn('seed-content.zip', names)

    def test_pwa_entry_points_to_boot(self):
        manifest = _read_json(os.path.join(OUT, 'manifest.json'))
        self.assertEqual(manifest.get('start_url'), './app/')
        self.assertEqual(manifest.get('scope'), './app/')
        with open(os.path.join(OUT, 'app', 'index.html'), 'r', encoding='utf-8') as f:
            boot_html = f.read()
        self.assertIn('href="../manifest.json"', boot_html)
        with open(os.path.join(OUT, 'app', 'sw.js'), 'r', encoding='utf-8') as f:
            boot_sw = f.read()
        self.assertIn('rewriteManifest', boot_sw)
        with open(os.path.join(OUT, 'sw.js'), 'r', encoding='utf-8') as f:
            biz_sw = f.read()
        self.assertIn('业务 SW 不得拦截', biz_sw)

    def test_hot_container_bypasses_legacy_pwa_cache(self):
        with open(os.path.join(OUT, 'index.html'), 'r', encoding='utf-8') as f:
            html = f.read()
        self.assertIn('window.__CX_HOT_CONTAINER__', html)
        self.assertIn('!window.__CX_HOT_CONTAINER__', html)
        with open(os.path.join(ROOT, 'src', 'static', 'js', 'shared', 'hot-update-client.js'), 'r', encoding='utf-8') as f:
            js = f.read()
        self.assertIn('window.__CX_HOT_CONTAINER__ = isBootContainer()', js)
        update_js = os.path.join(ROOT, 'src', 'static', 'js', 'app-update.js')
        if os.path.isfile(update_js):
            with open(update_js, 'r', encoding='utf-8') as f:
                self.assertIn('热更容器：内容与应用壳由 CXHotUpdate 管理', f.read())

    def test_boot_ok_waits_for_app_health(self):
        with open(os.path.join(ROOT, 'src', 'static', 'js', 'shared', 'hot-update-client.js'), 'r', encoding='utf-8') as f:
            js = f.read()
        self.assertIn('function scheduleMarkBootOk', js)
        self.assertIn('scheduleMarkBootOk();', js)
        self.assertIn("document.readyState === 'complete'", js)
        self.assertIn('failed = true', js)

    def test_web_content_falls_back_to_site_origin(self):
        with open(os.path.join(ROOT, 'src', 'static', 'js', 'shared', 'hot-update-client.js'), 'r', encoding='utf-8') as f:
            js = f.read()
        self.assertIn('window.location.origin + \'/\'', js)
        self.assertIn('window.Capacitor.isNativePlatform()', js)

    def test_client_has_kill_switch_and_stats(self):
        with open(os.path.join(ROOT, 'src', 'static', 'js', 'shared', 'hot-update-client.js'), 'r', encoding='utf-8') as f:
            js = f.read()
        self.assertIn('cu_hot_update_disabled', js)
        self.assertIn('cu_hot_stats_v1', js)
        self.assertIn('getStats: function', js)
        self.assertIn("document.addEventListener('cu:updated'", js)
        self.assertIn("document.addEventListener('su:rolled-back'", js)
        self.assertIn('disabled: disabled', js)
        self.assertIn("typeof content.cleanup === 'function'", js)


    def test_unified_auto_check_manager(self):
        with open(os.path.join(ROOT, 'src', 'static', 'js', 'shared', 'hot-update-client.js'), 'r', encoding='utf-8') as f:
            js = f.read()
        # 统一入口：按各端开关自动检查，合并为一次检查，有更新只提示不静默应用
        for needle in (
            'checkForUpdates: checkForUpdates',
            'applyAutoCheckSetting: applyAutoCheckSetting',
            'AUTO_CHECK_KEY', 'cu_hot_auto_last_check',
            'DISMISS_KEY', 'cu_hot_prompt_dismissed',
            'function presentUpdates', 'function applyFromPrompt',
            'releaseOnly: true',
            'bk_auto_check_update', 'cx_auto_check_update',
            '热更版本：', 'hotParts.join',
        ):
            self.assertIn(needle, js)
        # 不再保留旧的静默刷新/静默装壳定时器
        self.assertNotIn('setTimeout(function () { refreshContent(); }, 1200)', js)
        self.assertNotIn('setTimeout(function () { checkShell(); }, 2500)', js)
        # 旧更新器在热更容器内转入统一检查，且不再自行静默检查
        for app in ('sg', 'bible', 'cx'):
            path = os.path.join(os.path.dirname(ROOT), app, 'src', 'static', 'js', 'app-update.js')
            if not os.path.isfile(path):
                continue
            with open(path, 'r', encoding='utf-8') as f:
                src = f.read()
            self.assertIn('checkForUpdates({ manual: true', src, app)
            self.assertIn("if (window.__CX_HOT_CONTAINER__) return;", src, app)
            self.assertIn('forceLegacy', src, app)
        # 各端设置里的自动检查开关联动重新调度
        toggle_files = {
            'sg': os.path.join('src', 'static', 'js', 'theme-toggle.js'),
            'bible': os.path.join('src', 'static', 'js', 'bible-renderer.js'),
            'cx': os.path.join('src', 'static', 'js', 'theme-toggle.js'),
            'books': os.path.join('src', 'static', 'js', 'renderer', 'renderer-api.js'),
        }
        for app, rel in toggle_files.items():
            path = os.path.join(os.path.dirname(ROOT), app, rel)
            if not os.path.isfile(path):
                continue
            with open(path, 'r', encoding='utf-8') as f:
                src = f.read()
            self.assertIn('applyAutoCheckSetting', src, app)
        books_js = os.path.join(os.path.dirname(ROOT), 'books', 'src', 'static', 'js')
        if os.path.isdir(books_js):
            with open(os.path.join(books_js, 'app-update', 'au-init.js'), 'r', encoding='utf-8') as f:
                self.assertIn("if (window.__CX_HOT_CONTAINER__) return;", f.read())
            with open(os.path.join(books_js, 'app-update', 'au-changelog.js'), 'r', encoding='utf-8') as f:
                self.assertIn('checkForUpdates({ manual: true', f.read())
            with open(os.path.join(books_js, 'data-manager', 'dm-index.js'), 'r', encoding='utf-8') as f:
                self.assertIn("if (win.__CX_HOT_CONTAINER__) return;", f.read())
            with open(os.path.join(books_js, 'data-manager', 'dm-update.js'), 'r', encoding='utf-8') as f:
                self.assertIn("hot-container-managed", f.read())

    def test_content_manifest_keeps_initial_bundle_lean(self):
        manifest_path = os.path.join(OUT, 'content', 'manifest.json')
        if not os.path.isfile(manifest_path):
            return
        manifest = _read_json(manifest_path)
        files = []
        for shard in manifest.get('shards') or []:
            shard_obj = _read_json(os.path.join(OUT, 'content', shard['file']))
            files.extend(item['file'] for item in shard_obj.get('items') or [])
        ns = os.path.basename(ROOT)
        if ns == 'sg':
            self.assertIn('songs/index.json', files)
            self.assertTrue(any(f.startswith('jianpu/') for f in files),
                            '简谱数据属于 sg 应用内容，应随内容种子/热更发布')
        elif ns == 'bible':
            self.assertFalse(any(f.startswith('data/parsing/') for f in files))
            self.assertFalse(any(re.match(r'^data/bible/[^/]+/', f) for f in files),
                             '多译本子目录应在线按需下载缓存')
            self.assertIn('data/bible/01.json', files)
        elif ns == 'cx':
            dated = sorted({f.split('/')[0] for f in files if re.match(r'^\d{4}-\d{2}/', f)})
            self.assertLessEqual(len(dated), 5, f'训练批次应仅保留最新 5 个: {dated}')
        elif ns == 'books':
            self.assertIn('zl-data/books-index.json', files)
            self.assertFalse(any(f.startswith('zl-data/books/') for f in files),
                             '批量书籍不进入内容种子')


class ContentRulesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, 'output')
        os.makedirs(self.root)
        with open(os.path.join(self.tmp.name, 'config.yaml'), 'w', encoding='utf-8') as f:
            f.write('batch_processing:\n  max_latest_trainings: 5\n')
        self._write('songs/index.json', '{}')
        self._write('jianpu/index.json', '{}')
        self._write('jianpu/a/A1.json', '{}')
        self._write('data/bible/01.json', '{}')
        self._write('data/bible/zh-cuv/01.json', '{}')
        self._write('data/parsing/01.json', '{}')
        self._write('data/bible-versions.json', '{}')
        self._write('data/strongs-dict.json', '{}')
        self._write('data/cx.json', '{}')
        self._write('trainings.json', '{}')
        self._write('resource-packs.json', json.dumps({'packs': [{'trainings': [{'path': '2025-07'}]}]}))
        for name in ('2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01', '2025-07'):
            self._write(name + '/t.json', '{}')
        self._write('books/x.json', '{}')
        self._write('zl-data/books-index.json', '{}')
        self._write('zl-data/manifests/a.json', '{}')
        self._write('zl-data/books/01.json', '{}')
        self._write('zl-data/packs/p.zip', '')
        self._write('zl-data/release.json', '{}')

    def tearDown(self):
        self.tmp.cleanup()

    def _write(self, rel, content):
        path = os.path.join(self.root, *rel.split('/'))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(content)

    def _files(self, ns):
        cf = _load_content_manifest()
        return {item['file'] for items in cf.collect_items(self.root, ns).values()
                for item in items}

    def test_sg_songs_and_jianpu(self):
        self.assertEqual(self._files('sg'), {
            'songs/index.json', 'jianpu/index.json', 'jianpu/a/A1.json', 'resource-packs.json',
        })

    def test_cx_only_latest_five_trainings(self):
        files = self._files('cx')
        self.assertIn('2026-02/t.json', files)
        self.assertIn('2026-06/t.json', files)
        self.assertNotIn('2026-01/t.json', files)
        self.assertNotIn('2025-07/t.json', files)
        self.assertIn('data/cx.json', files)
        self.assertIn('trainings.json', files)

    def test_bible_primary_translation_only(self):
        files = self._files('bible')
        self.assertIn('data/bible/01.json', files)
        self.assertIn('data/strongs-dict.json', files)
        self.assertNotIn('data/bible/zh-cuv/01.json', files)
        self.assertNotIn('data/parsing/01.json', files)

    def test_books_bulk_books_excluded(self):
        files = self._files('books')
        self.assertIn('zl-data/books-index.json', files)
        self.assertIn('zl-data/manifests/a.json', files)
        self.assertIn('data/bible/01.json', files)
        self.assertIn('books/x.json', files)
        self.assertNotIn('zl-data/books/01.json', files)
        self.assertNotIn('zl-data/packs/p.zip', files)


if __name__ == '__main__':
    unittest.main(verbosity=2)
