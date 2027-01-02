# -*- coding: utf-8 -*-
"""热更发布脚本（build_hot_release.py / bump_version.py）单元测试。"""

import base64
import hashlib
import json
import os
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
import sys

if os.path.join(ROOT, 'scripts') not in sys.path:
    sys.path.insert(0, os.path.join(ROOT, 'scripts'))

import build_hot_release as bhr  # noqa: E402
import release_kind as rk  # noqa: E402
import dev_version as dv  # noqa: E402
import dev_channel as dch  # noqa: E402
import version_code as vc  # noqa: E402


def _write(path, content=b'x'):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode('utf-8'))


def _write_json(path, data):
    _write(path, json.dumps(data, ensure_ascii=False, indent=2))


class VersionTests(unittest.TestCase):
    def test_parse_and_base_line(self):
        self.assertEqual(bhr.parse_version('0.6.7'), (0, 6, 7))
        self.assertEqual(bhr.base_line('0.6.7'), '0.6')
        self.assertEqual(bhr.base_line('1.10.3'), '1.10')
        with self.assertRaises(ValueError):
            bhr.parse_version('1.0')

    def test_bump_sg_package(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write_json(os.path.join(tmp, 'package.json'), {'name': 'sg', 'version': '0.6.7'})
            r = bhr.bump_version(tmp, 'sg', 'hot')
            self.assertEqual(r['new'], '0.6.8')
            with open(os.path.join(tmp, 'package.json'), encoding='utf-8') as f:
                self.assertEqual(json.load(f)['version'], '0.6.8')
            r = bhr.bump_version(tmp, 'sg', 'apk')
            self.assertEqual(r['new'], '0.7.0')

    def test_bump_bible_updates_both_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write_json(os.path.join(tmp, 'app_config.json'), {'version': '1.0.5', 'app_id': 'x'})
            _write_json(os.path.join(tmp, 'package.json'), {'version': '1.0.5'})
            r = bhr.bump_version(tmp, 'bible', 'hot')
            self.assertEqual(r['new'], '1.0.6')
            self.assertEqual(sorted(r['changed']), ['app_config.json', 'package.json'])
            for name in ('app_config.json', 'package.json'):
                with open(os.path.join(tmp, name), encoding='utf-8') as f:
                    self.assertEqual(json.load(f)['version'], '1.0.6')

    def test_bump_cx_only_app_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write_json(os.path.join(tmp, 'app_config.json'), {'version': '1.6.6'})
            _write_json(os.path.join(tmp, 'package.json'), {'version': '1.0.0'})
            r = bhr.bump_version(tmp, 'cx', 'apk')
            self.assertEqual(r['new'], '1.7.0')
            self.assertEqual(r['changed'], ['app_config.json'])
            with open(os.path.join(tmp, 'package.json'), encoding='utf-8') as f:
                self.assertEqual(json.load(f)['version'], '1.0.0')


class ReleaseKindTests(unittest.TestCase):
    def test_no_tag_fallback(self):
        self.assertEqual(rk.classify_versions('1.0.0', None), ('apk', None))
        self.assertEqual(rk.classify_versions('1.0.1', None), ('hot', None))

    def test_same_base(self):
        self.assertEqual(rk.classify_versions('1.0.2', '1.0.1'), ('hot', '1.0.1'))
        self.assertEqual(rk.classify_versions('1.0.1', '1.0.1'), ('apk', '1.0.1'))
        with self.assertRaises(ValueError):
            rk.classify_versions('1.0.0', '1.0.1')

    def test_new_base(self):
        self.assertEqual(rk.classify_versions('1.1.0', '1.0.5'), ('apk', '1.0.5'))
        with self.assertRaises(ValueError):
            rk.classify_versions('1.1.1', '1.0.5')
        with self.assertRaises(ValueError):
            rk.classify_versions('0.9.0', '1.0.5')

    def test_parse_tag_ignores_invalid(self):
        self.assertEqual(rk.parse_tag('v1.2.3'), (1, 2, 3))
        self.assertIsNone(rk.parse_tag('v0.1018'))
        self.assertIsNone(rk.parse_tag('v2.0.0-beta'))

    def test_latest_tag_chosen_by_version(self):
        out = b'v1.0.9\nv1.0.10\nv0.1018\nv2.0.0-beta\n'
        with mock.patch('release_kind.subprocess.check_output', return_value=out):
            self.assertEqual(rk.latest_apk_tag(ROOT), ((1, 0, 10), 'v1.0.10'))


class ManifestTests(unittest.TestCase):
    def _build(self, ns, files, version='1.0.0', config_yaml=None, packs=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = os.path.join(tmp.name, ns)
        out = os.path.join(root, 'output')
        for rel, content in files.items():
            _write(os.path.join(out, *rel.split('/')), content)
        _write_json(os.path.join(root, 'app_config.json'), {'version': version})
        _write_json(os.path.join(root, 'package.json'), {'version': version})
        if config_yaml:
            _write(os.path.join(root, 'config.yaml'), config_yaml)
        if packs is not None:
            _write_json(os.path.join(out, 'resource-packs.json'), packs)
        return root, out

    def _manifest(self, root, ns, out):
        result = bhr.build_hot_release(root, ns, out)
        with open(os.path.join(out, 'hot', 'manifest.json'), encoding='utf-8') as f:
            manifest = json.load(f)
        with open(os.path.join(out, 'hot', 'release.json'), encoding='utf-8') as f:
            release = json.load(f)
        return result, manifest, release

    def test_source_commit_in_runtime_and_release_before_hashing(self):
        # 开发 APK 已预先写好版本号，与正式包一样走普通清单入口。
        for version in ('1.0.0', '1.0.1045-dev.45.abcdef01'):
            cfg = {'app': 'sg', 'version': version, 'autoCheckDefault': True}
            root, out = self._build('sg', {'index.html': 'window.__CX_HOT__ = %s;' % json.dumps(cfg)}, version)
            for sha, expected in [('ABCDEF01' * 5, 'abcdef01'), ('12345678invalid', ''), ('1234567', ''), ('', '')]:
                with self.subTest(version=version, sha=sha), mock.patch.dict(os.environ, GITHUB_SHA=sha):
                    _, _, release = self._manifest(root, 'sg', out)
                    self.assertEqual(release['commit'], expected)
                    with open(os.path.join(out, 'index.html'), encoding='utf-8') as f:
                        runtime = json.loads(f.read().split(' = ', 1)[1].rstrip(';'))
                    self.assertEqual(runtime, dict(cfg, commit=expected))
                    bhr.verify_hot_manifest(root, 'sg', out)

    def test_sg_excludes_big_resources_and_metadata(self):
        root, out = self._build('sg', {
            'index.html': 'a',
            'js/app.js': 'b',
            'songs/index.json': 'c',
            'jianpu/letter.json': 'd',
            'resource-packs/big.zip': 'e',
            'hot/old-manifest.json': 'f',
            'version.json': '{}',
            'functions/worker.js': 'g',
        }, version='0.6.7')
        result, manifest, release = self._manifest(root, 'sg', out)
        paths = [item['path'] for item in manifest['files']]
        self.assertEqual(paths, ['index.html', 'jianpu/letter.json', 'js/app.js', 'songs/index.json'])
        self.assertEqual(manifest['schema'], 1)
        self.assertEqual(manifest['app'], 'sg')
        self.assertEqual(manifest['version'], '0.6.7')
        self.assertEqual(release['schema'], 1)
        self.assertEqual(release['baseLine'], '0.6')
        # 不输出 minBase：原生包更由 baseLine 判定；旧版 PWA 客户端若读到 minBase > 自身 baseLine 会误判为包更
        self.assertNotIn('minBase', release)
        self.assertEqual(release['version'], '0.6.7')
        raw = open(os.path.join(out, 'hot', 'manifest.json'), 'rb').read()
        self.assertEqual(release['manifest']['sha256'], hashlib.sha256(raw).hexdigest())
        self.assertEqual(release['manifest']['size'], len(raw))
        self.assertEqual(result['fileCount'], 4)
        expected_total = sum(len(v) for k, v in {
            'index.html': 'a', 'jianpu/letter.json': 'd', 'js/app.js': 'b', 'songs/index.json': 'c'
        }.items())
        self.assertEqual(manifest['totalSize'], expected_total)
        for item in manifest['files']:
            self.assertEqual(len(item['sha256']), 64)

    def test_bible_excludes_other_translations_and_parsing(self):
        root, out = self._build('bible', {
            'index.html': 'a',
            'data/bible/01.json': 'main',
            'data/bible/zh-cuv/01.json': 'other',
            'data/parsing/01.json': 'parsing',
            'data/bible-versions.json': 'meta',
            'speedtest.bin': 'speed',
            'js/app.js': 'b',
        }, version='1.0.5')
        _, manifest, _ = self._manifest(root, 'bible', out)
        paths = [item['path'] for item in manifest['files']]
        self.assertEqual(paths, ['data/bible-versions.json', 'data/bible/01.json', 'index.html', 'js/app.js'])

    def test_cx_excludes_packed_and_old_trainings(self):
        root, out = self._build('cx', {
            'index.html': 'a',
            'data/x.json': 'b',
            'resource-packs/rp.zip': 'c',
            'data-sql/x.db': 'd',
            'resource-packs.json': '{}',
            'trainings.json': '[]',
            '2026-06/2026-06/a.json': 'latest-packed',
            '2026-05/2026-05/a.json': 'keep',
            '2025-01/2025-01/a.json': 'old',
        }, version='1.6.6', config_yaml='max_latest_trainings: 2\n', packs={
            'packs': [{'trainings': [{'path': '2026-06'}]}]
        })
        _, manifest, _ = self._manifest(root, 'cx', out)
        paths = [item['path'] for item in manifest['files']]
        self.assertIn('2026-05/2026-05/a.json', paths)
        self.assertNotIn('2025-01/2025-01/a.json', paths)
        self.assertNotIn('2026-06/2026-06/a.json', paths)
        self.assertNotIn('resource-packs/rp.zip', paths)
        self.assertNotIn('data-sql/x.db', paths)
        self.assertIn('resource-packs.json', paths)
        self.assertIn('trainings.json', paths)
        self.assertIn('data/x.json', paths)

    def test_books_only_keeps_index_under_zl_data(self):
        root, out = self._build('books', {
            'index.html': 'a',
            'data/bible.json': 'b',
            'books/b.json': 'c',
            'zl-data/books-index.json': '{}',
            'zl-data/manifests/series.json': '{}',
            'zl-data/books/one.json': 'big',
            'zl-data/packs/p.zip': 'big',
            'zl-data/release.json': '{}',
            'speedtest.bin': 'big',
            'packs/book.zip': 'big',
            'download.apk': 'big',
            'release.json': '{}',
            'js/app.js': 'd',
        }, version='0.6.4')
        _, manifest, _ = self._manifest(root, 'books', out)
        paths = [item['path'] for item in manifest['files']]
        self.assertIn('zl-data/books-index.json', paths)
        self.assertNotIn('zl-data/manifests/series.json', paths)
        self.assertIn('data/bible.json', paths)
        self.assertIn('books/b.json', paths)
        self.assertNotIn('zl-data/books/one.json', paths)
        self.assertNotIn('zl-data/packs/p.zip', paths)
        self.assertNotIn('zl-data/release.json', paths)
        self.assertNotIn('speedtest.bin', paths)
        self.assertNotIn('packs/book.zip', paths)
        self.assertNotIn('download.apk', paths)
        self.assertNotIn('release.json', paths)

    def test_prune_apk_matches_manifest_exclusions(self):
        root, out = self._build('books', {
            'index.html': 'a',
            'js/app.js': 'b',
            'zl-data/books-index.json': '{}',
            'zl-data/manifests/series.json': '{}',
            'zl-data/books/one.json': 'big',
            'speedtest.bin': 'big',
            'packs/book.zip': 'big',
            'download.apk': 'big',
            'app/old.html': 'old',
            'content/old.json': 'old',
            'shell/old.html': 'old',
            'shell-meta.json': 'old',
            'version.json': '{}',
        }, version='0.6.4')
        self._manifest(root, 'books', out)
        removed = bhr.prune_output_for_apk(root, 'books', out)
        self.assertIn('zl-data/books/', removed)
        self.assertIn('zl-data/manifests/', removed)
        self.assertIn('speedtest.bin', removed)
        self.assertIn('packs/', removed)
        self.assertIn('download.apk', removed)
        self.assertIn('app/', removed)
        self.assertIn('content/', removed)
        self.assertIn('shell/', removed)
        self.assertTrue(os.path.isfile(os.path.join(out, 'index.html')))
        self.assertTrue(os.path.isfile(os.path.join(out, 'hot', 'manifest.json')))
        self.assertTrue(os.path.isfile(os.path.join(out, 'hot', 'release.json')))
        self.assertTrue(os.path.isfile(os.path.join(out, 'zl-data', 'books-index.json')))
        self.assertFalse(os.path.exists(os.path.join(out, 'zl-data', 'manifests')))
        self.assertFalse(os.path.exists(os.path.join(out, 'speedtest.bin')))
        self.assertFalse(os.path.exists(os.path.join(out, 'packs')))
        self.assertFalse(os.path.exists(os.path.join(out, 'download.apk')))
        self.assertFalse(os.path.exists(os.path.join(out, 'zl-data', 'books')))
        self.assertFalse(os.path.exists(os.path.join(out, 'app')))
        self.assertFalse(os.path.exists(os.path.join(out, 'shell-meta.json')))

    def test_cleanup_legacy_output(self):
        root, out = self._build('sg', {'index.html': 'a'}, version='0.6.7')
        for rel in ('app/index.html', 'content/release.json', 'shell/release.json', 'shell-meta.json'):
            _write(os.path.join(out, *rel.split('/')), 'old')
        removed = bhr.cleanup_legacy_output(root, out)
        self.assertEqual(sorted(removed), sorted(['app/', 'content/', 'shell/', 'shell-meta.json']))
        self.assertTrue(os.path.isfile(os.path.join(out, 'index.html')))

    def test_web_legacy_app_compat_written_and_pruned_for_apk(self):
        root, out = self._build('sg', {
            'index.html': 'a',
            'js/app.js': 'b',
        }, version='0.6.7')
        result, manifest, _ = self._manifest(root, 'sg', out)
        paths = [item['path'] for item in manifest['files']]
        self.assertNotIn('app/index.html', paths)
        self.assertNotIn('app/sw.js', paths)
        self.assertEqual(sorted(result['legacyCompat']), ['app/index.html', 'app/sw.js'])
        old_index = open(os.path.join(out, 'app', 'index.html'), encoding='utf-8').read()
        self.assertIn('location.replace', old_index)
        self.assertIn('../', old_index)
        old_sw = open(os.path.join(out, 'app', 'sw.js'), encoding='utf-8').read()
        self.assertIn('unregister', old_sw)
        self.assertIn('caches.keys', old_sw)
        self.assertIn("k.indexOf('cu-') === 0", old_sw)
        self.assertNotIn("keys.map(function (k) { return caches.delete(k); })", old_sw)
        removed = bhr.prune_output_for_apk(root, 'sg', out)
        self.assertIn('app/', removed)
        self.assertFalse(os.path.exists(os.path.join(out, 'app')))
        self.assertTrue(os.path.isfile(os.path.join(out, 'hot', 'release.json')))

    def test_manifest_is_deterministic(self):
        root, out = self._build('sg', {
            'z.json': 'z',
            'a.json': 'a',
            'm/b.json': 'b',
        }, version='0.6.7')
        _, m1, r1 = self._manifest(root, 'sg', out)
        _, m2, r2 = self._manifest(root, 'sg', out)
        self.assertEqual(m1, m2)
        self.assertEqual(r1['manifest'], r2['manifest'])
        self.assertEqual([f['path'] for f in m1['files']], ['a.json', 'm/b.json', 'z.json'])

    def test_verify_hot_manifest(self):
        root, out = self._build('sg', {
            'index.html': 'a',
            'js/app.js': 'b',
        }, version='0.6.7')
        self._manifest(root, 'sg', out)
        result = bhr.verify_hot_manifest(root, 'sg', out)
        self.assertEqual(result['fileCount'], 2)
        self.assertEqual(result['version'], '0.6.7')

        # 文件内容变化后校验失败
        _write(os.path.join(out, 'js', 'app.js'), 'changed')
        with self.assertRaisesRegex(ValueError, '不一致'):
            bhr.verify_hot_manifest(root, 'sg', out)

        # 重建后通过；删除清单内文件后失败
        self._manifest(root, 'sg', out)
        os.remove(os.path.join(out, 'js', 'app.js'))
        with self.assertRaisesRegex(ValueError, '清单多出'):
            bhr.verify_hot_manifest(root, 'sg', out)

    def test_verify_detects_new_file_and_version_mismatch(self):
        root, out = self._build('books', {'index.html': 'a'}, version='0.6.4')
        self._manifest(root, 'books', out)
        _write(os.path.join(out, 'js', 'new.js'), 'new')
        with self.assertRaisesRegex(ValueError, '清单缺少'):
            bhr.verify_hot_manifest(root, 'books', out)
        _write_json(os.path.join(root, 'app_config.json'), {'version': '0.6.5'})
        with self.assertRaisesRegex(ValueError, '版本过旧'):
            bhr.verify_hot_manifest(root, 'books', out)

    def test_capacitor_generated_files_ignored(self):
        # cap sync 会向原生 webDir 写入空的 Cordova 桥接文件，清单生成与校验都应忽略
        root, out = self._build('books', {
            'index.html': 'a',
            'js/app.js': 'b',
        }, version='0.7.0')
        self._manifest(root, 'books', out)
        for rel in ('cordova.js', 'cordova_plugins.js', 'capacitor.config.json'):
            _write(os.path.join(out, *rel.split('/')), '')
        result = bhr.verify_hot_manifest(root, 'books', out)
        self.assertEqual(result['fileCount'], 2)
        _, manifest, _ = self._manifest(root, 'books', out)
        self.assertEqual([item['path'] for item in manifest['files']], ['index.html', 'js/app.js'])


class DevVersionTests(unittest.TestCase):
    def test_version_code_formula(self):
        self.assertEqual(vc.version_code_for('1.7.1'), 1070001)
        self.assertEqual(vc.version_code_for('1.7.1045-dev.45.b4f032c9'), 1071045)
        self.assertEqual(vc.version_code_for('1.8.0'), 1080000)
        self.assertEqual(vc.version_code_for('0.7.0'), 70000)
        self.assertEqual(vc.version_code_for('1.10.3'), 1100003)
        self.assertGreater(vc.version_code_for('1.7.1045-dev.45.b4f032c9'), vc.version_code_for('1.7.1'))
        self.assertGreater(vc.version_code_for('1.8.0'), vc.version_code_for('1.7.1045-dev.45.b4f032c9'))
        self.assertGreater(vc.version_code_for('1.7.1'), 10701, '新公式应大于旧公式已安装包')
        for bad in ('1.7', 'abc', '1.7.10000', ''):
            with self.assertRaises(ValueError):
                vc.version_code_for(bad)

    def test_dev_version(self):
        self.assertEqual(dv.make_dev_version('1.7.1', 45, 'b4f032c9'), '1.7.1045-dev.45.b4f032c9')
        self.assertEqual(dv.make_dev_version('1.7.1', '45', 'B4F032C9ABCDEF'), '1.7.1045-dev.45.b4f032c9')
        self.assertEqual(dv.dev_base_line('1.7.1045-dev.45.b4f032c9'), '1.7')
        for args in [
            ('1.7.1', 0, 'b4f032c9'),
            ('1.7.1', 9000, 'b4f032c9'),
            ('1.7.1', 45, 'abc'),
            ('1.7.1000', 45, 'b4f032c9'),
            ('1.7', 45, 'b4f032c9'),
        ]:
            with self.assertRaises(ValueError):
                dv.make_dev_version(*args)

    def test_bump_blocked_in_dev_slot(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write_json(os.path.join(tmp, 'package.json'), {'name': 'sg', 'version': '0.6.999'})
            with self.assertRaises(ValueError):
                bhr.bump_version(tmp, 'sg', 'hot')
            r = bhr.bump_version(tmp, 'sg', 'apk')
            self.assertEqual(r['new'], '0.7.0')


class DevManifestTests(unittest.TestCase):
    def _make_sg_project(self, tmp, version='0.6.7'):
        _write_json(os.path.join(tmp, 'package.json'), {'name': 'sg', 'version': version})
        out = os.path.join(tmp, 'output')
        hot_cfg = {'app': 'sg', 'version': version, 'baseLine': '0.6', 'autoCheckDefault': True, 'releasePath': 'hot/release.json'}
        index = ('<!doctype html><html><head><script>window.__CX_HOT__ = %s;</script></head><body>sg</body></html>'
                 % json.dumps(hot_cfg, ensure_ascii=False))
        _write(os.path.join(out, 'index.html'), index)
        _write(os.path.join(out, 'js', 'app.js'), 'console.log(1);')
        _write(os.path.join(out, 'extra.bin'), b'not-in-manifest')
        _write_json(os.path.join(out, 'version.json'), {'version': version})
        return out

    @mock.patch.dict(os.environ, GITHUB_SHA='12345678' * 5)
    def test_dev_manifest_rewrites_version_and_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = self._make_sg_project(tmp)
            bhr.build_hot_release(tmp, 'sg')  # 模拟 main.py 已写入不同的提交
            r = bhr.build_hot_release(tmp, 'sg', dev={'run_number': 45, 'commit': 'B4F032C9' * 5})
            self.assertEqual(r['channel'], 'dev')
            self.assertEqual(r['version'], '0.6.1045-dev.45.b4f032c9')
            self.assertEqual(r['baseLine'], '0.6')
            # 仓库版本文件不被改写
            with open(os.path.join(tmp, 'package.json'), encoding='utf-8') as f:
                self.assertEqual(json.load(f)['version'], '0.6.7')
            with open(os.path.join(out, 'hot', 'release.json'), encoding='utf-8') as f:
                rel = json.load(f)
            self.assertEqual(rel['channel'], 'dev')
            self.assertEqual(rel['buildId'], 45)
            self.assertEqual(rel['commit'], 'b4f032c9')
            self.assertEqual(rel['version'], '0.6.1045-dev.45.b4f032c9')
            self.assertEqual(rel['baseLine'], '0.6')
            with open(os.path.join(out, 'hot', 'manifest.json'), 'rb') as f:
                mbytes = f.read()
            self.assertEqual(hashlib.sha256(mbytes).hexdigest(), rel['manifest']['sha256'])
            self.assertEqual(len(mbytes), rel['manifest']['size'])
            manifest = json.loads(mbytes.decode('utf-8'))
            self.assertEqual(manifest['version'], '0.6.1045-dev.45.b4f032c9')
            paths = [i['path'] for i in manifest['files']]
            self.assertIn('index.html', paths)
            self.assertNotIn('version.json', paths)
            with open(os.path.join(out, 'index.html'), 'rb') as f:
                index = f.read()
            entry = next(item for item in manifest['files'] if item['path'] == 'index.html')
            self.assertEqual(entry['sha256'], hashlib.sha256(index).hexdigest())
            html = index.decode('utf-8')
            self.assertIn('"commit":"b4f032c9"', html)
            self.assertNotIn('12345678', html)
            self.assertIn('"channel":"dev"', html)
            self.assertIn('"version":"0.6.1045-dev.45.b4f032c9"', html)
            self.assertIn('"devBuildId":45', html)
            self.assertIn('"devCommit":"b4f032c9"', html)
            # 二次开发版构建应拒绝（index.html 已是开发版配置）
            with self.assertRaises(RuntimeError):
                bhr.build_hot_release(tmp, 'sg', dev={'run_number': 46, 'commit': 'c0ffee12'})

    def test_dev_manifest_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = self._make_sg_project(tmp)
            with self.assertRaises(ValueError):
                bhr.build_hot_release(tmp, 'sg', dev={'run_number': 0, 'commit': 'b4f032c9'})
            with self.assertRaises(ValueError):
                bhr.build_hot_release(tmp, 'sg', dev={'run_number': 45, 'commit': ''})
            # 缺少 __CX_HOT__ 注入时失败
            _write(os.path.join(out, 'index.html'), '<html><body>no config</body></html>')
            with self.assertRaises(RuntimeError):
                bhr.build_hot_release(tmp, 'sg', dev={'run_number': 45, 'commit': 'b4f032c9'})

    def test_release_stable_has_no_channel(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = self._make_sg_project(tmp)
            r = bhr.build_hot_release(tmp, 'sg')
            self.assertEqual(r['channel'], 'stable')
            self.assertNotIn('channel', r['release'])
            self.assertNotIn('buildId', r['release'])

    def test_stage_dev_publish_only_manifest_files_and_hot(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = self._make_sg_project(tmp)
            bhr.build_hot_release(tmp, 'sg', dev={'run_number': 45, 'commit': 'b4f032c9'})
            dest = os.path.join(tmp, 'devsite')
            staged = bhr.stage_dev_publish(tmp, 'sg', dest_dir=dest)
            self.assertEqual(staged['version'], '0.6.1045-dev.45.b4f032c9')
            self.assertTrue(os.path.isfile(os.path.join(dest, 'index.html')))
            self.assertTrue(os.path.isfile(os.path.join(dest, 'js', 'app.js')))
            self.assertTrue(os.path.isfile(os.path.join(dest, 'hot', 'manifest.json')))
            self.assertTrue(os.path.isfile(os.path.join(dest, 'hot', 'release.json')))
            self.assertFalse(os.path.exists(os.path.join(dest, 'version.json')))
            # 发布目录不能与 output 重叠
            with self.assertRaises(ValueError):
                bhr.stage_dev_publish(tmp, 'sg', dest_dir=os.path.join(out, 'nested'))
            with self.assertRaises(ValueError):
                bhr.stage_dev_publish(tmp, 'sg', dest_dir=tmp)
        # 正式清单不能发布到 dev-site
        with tempfile.TemporaryDirectory() as tmp:
            self._make_sg_project(tmp)
            bhr.build_hot_release(tmp, 'sg')
            with self.assertRaises(ValueError):
                bhr.stage_dev_publish(tmp, 'sg', dest_dir=os.path.join(tmp, 'devsite'))

    def test_cli_dev_and_stage_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = self._make_sg_project(tmp)
            dest = os.path.join(tmp, 'devsite')
            rc = bhr.main([
                '--app', 'sg', '--project', tmp, '--output', out,
                '--dev', '--run-number', '45', '--commit', 'b4f032c9', '--stage-dir', dest,
            ])
            self.assertEqual(rc, 0)
            self.assertTrue(os.path.isfile(os.path.join(dest, 'hot', 'release.json')))
            # 缺少参数返回 2
            self.assertEqual(bhr.main(['--app', 'sg', '--project', tmp, '--output', out, '--dev']), 2)


class DevChannelTests(unittest.TestCase):
    def test_config_urls_and_mirrors(self):
        cfg = dch.dev_channel_config('cx', ['https://gh-proxy.com', 'https://gh-proxy.com/', 'https://ghproxy.net/', 'not-a-url', ''])
        self.assertEqual(cfg['repo'], 'zhao-zg/cx')
        self.assertEqual(cfg['apk'], 'TeHui-dev.apk')
        self.assertEqual(cfg['mirrors'], ['https://gh-proxy.com/', 'https://ghproxy.net/'])
        self.assertEqual(cfg['hotBaseUrls'][0], 'https://raw.githubusercontent.com/zhao-zg/cx/dev-site/')
        self.assertIn('https://gh-proxy.com/https://raw.githubusercontent.com/zhao-zg/cx/dev-site/', cfg['hotBaseUrls'])
        self.assertEqual(cfg['apkMetaUrls'][0], 'https://github.com/zhao-zg/cx/releases/download/dev/dev-apk.json')
        self.assertEqual(cfg['apkUrl'], 'https://github.com/zhao-zg/cx/releases/download/dev/TeHui-dev.apk')
        self.assertIn('https://gh-proxy.com/https://github.com/zhao-zg/cx/releases/download/dev/TeHui-dev.apk', cfg['apkUrls'])
        for app, repo, apk in [
            ('sg', 'zhao-zg/sg', 'Hymn-dev.apk'),
            ('bible', 'zhao-zg/bible', 'bible-dev.apk'),
            ('cx', 'zhao-zg/cx', 'TeHui-dev.apk'),
            ('books', 'zhao-zg/books', 'Books-dev.apk'),
        ]:
            c = dch.dev_channel_config(app)
            self.assertEqual((c['repo'], c['apk']), (repo, apk))
        with self.assertRaises(ValueError):
            dch.dev_channel_config('nope')

    def test_rc4_encrypt_roundtrip(self):
        enc = dch.dev_channel_config_enc('cx', ['https://gh-proxy.com/'])
        self.assertNotIn('zhao-zg', enc)
        raw = base64.b64decode(enc)
        self.assertNotIn(b'zhao-zg', raw, '加密后二进制不应含明文仓库名')
        plain = dch.rc4_crypt(raw, dch.DEV_CFG_KEY.encode('utf-8')).decode('utf-8')
        cfg = json.loads(plain)
        self.assertEqual(cfg['repo'], 'zhao-zg/cx')
        self.assertEqual(cfg['mirrors'], ['https://gh-proxy.com/'])
        wrong = dch.rc4_crypt(raw, b'wrong-key').decode('utf-8', 'ignore')
        self.assertFalse(wrong.startswith('{'))
        # 固定夹具（JS 单测 TEST_DEVCFG_SG_ENC 同值）：防止 Python/JS 两端 RC4 算法或口令漂移
        self.assertEqual(
            dch.dev_channel_config_enc('sg', []),
            'MJbjLG929APl//BmSIeHAA/CPPlagqyCspPI9O1dAwyb8cDZR1FYd07KZxa6ZEOdtBF3OGpkUZ2d3O6wOREw3pNexmd1VQ0lx1ZWYoHmZFO3Hso2R9cmXZ6rO7IeCrQKxLRqgO01IXK90ALLbfms616VdGZ2qxPzg/vKd5xYlf9PE1/PZQ92MW8IJVqV2GRwXdQBDBpusvHZAjUDO0sP7HlfrTZ+BMbWuD4yf52ZcwUaW0sHc8v25LITIMmmCpHIFNIpIDtECS9qLdZNoj4VOkiINaY7OJ/jZHazecv+RY1n4ruPRKiDT62/YoAahQXHp8ITOjiEIUr9HOoAc218gf3nmkn1OXgdZqmh6uVEKFnVjUduD7FUPeniC/4jpIBKygHYewUNTlJEH7C5zowGcYQLVT2yTfHDlU2oMnOz9TteWnameyVyIPAm2cq29J6jMGz3r1LUPE7p/3KRqCfITz0ZFLKxPHbQ3K9JmQy7wflZm8ZUuzv4yjJKPlU14bRuqRlyyNmueAf22duCBOw='
        )


if __name__ == '__main__':
    unittest.main()
