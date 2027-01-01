# -*- coding: utf-8 -*-
"""python scripts/test_tts_distribution.py — no app build or real checkout writes."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


class DistributionTest(unittest.TestCase):
    def test_isolated_checkouts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            books = root / 'books'
            scripts = books / 'scripts'
            scripts.mkdir(parents=True)
            for name in ('distribute-tts.js', 'check_tts.py'):
                shutil.copyfile(Path(__file__).with_name(name), scripts / name)
            source = books / 'shared/tts'
            (source / 'android').mkdir(parents=True)
            (source / 'tts-core.js').write_bytes('// 中文\r\n'.encode())
            (source / 'tts-diagnostics.js').write_bytes(b'// diagnostics')
            for name in ('NativeTTSPlugin.java', 'TTSForegroundService.java', 'Extra.java'):
                (source / 'android' / name).write_bytes(
                    b'package com.stmn.tts;\r\n// com.stmn.tts.PLAY stmn_tts_channel\r\n')
            apps = {'books': 'com.books.app', 'cx': 'com.tehui.offline', 'bible': 'com.bible.reader'}
            for app, app_id in apps.items():
                dest = root / app
                (dest / 'android/app/src/main/java' / app_id.replace('.', '/')).mkdir(parents=True)
                (dest / 'capacitor.config.json').write_text(json.dumps({'appId': app_id}), encoding='utf-8')

            def run(*args, fails=False):
                result = subprocess.run(args, capture_output=True)
                self.assertEqual(result.returncode != 0, fails, result.stderr)

            distribute = ('node', scripts / 'distribute-tts.js')
            run(*distribute, '--check', fails=True)
            self.assertFalse((books / 'tts-lock.json').exists())
            run(*distribute)
            run(*distribute, '--check')
            original = (source / 'tts-diagnostics.js').read_bytes()
            (source / 'tts-diagnostics.js').write_bytes(b'// changed')
            run(sys.executable, scripts / 'check_tts.py', fails=True)
            run(*distribute, '--check', fails=True)
            (source / 'tts-diagnostics.js').write_bytes(original)
            versions = set()
            for app, app_id in apps.items():
                dest = root / app
                versions.add(json.loads((dest / 'tts-lock.json').read_text())['version'])
                core_js = (dest / 'src/static/js/shared/tts/tts-core.js').read_text(encoding='utf-8')
                self.assertTrue(core_js.endswith('// 中文\n\n// diagnostics'))
                extra = dest / 'android/app/src/main/java' / app_id.replace('.', '/') / 'Extra.java'
                text = extra.read_text(encoding='utf-8')
                self.assertIn('package ' + app_id + ';', text)
                self.assertIn(app_id.rsplit('.', 1)[0] + '.tts.PLAY ' + app + '_tts_channel', text)
                extra.write_bytes(text.replace('\n', '\r\n').encode())
                run(sys.executable, dest / 'scripts/check_tts.py')
            self.assertEqual(len(versions), 1)
            run(*distribute, '--check')
            extra.write_bytes(b'changed')
            run(*distribute, '--check', fails=True)
            self.assertEqual(extra.read_bytes(), b'changed')
            run(sys.executable, dest / 'scripts/check_tts.py', fails=True)

            bundle = root / 'bundle'
            (bundle / 'hot').mkdir(parents=True)
            core = 'js/shared/tts/tts-core.js'
            (bundle / core).parent.mkdir(parents=True)
            shutil.copyfile(books / 'src/static' / core, bundle / core)
            shutil.copyfile(Path(__file__).resolve().parents[1] / 'src/static/index.html', bundle / 'index.html')
            (bundle / 'js/speech.js').write_bytes(b'// adapter')
            files = [{'path': p, 'sha256': hashlib.sha256((bundle / p).read_bytes()).hexdigest()}
                     for p in ('index.html', 'js/speech.js', core)]
            manifest = bundle / 'hot/manifest.json'
            manifest.write_text(json.dumps({'files': files}), encoding='utf-8')
            run(sys.executable, scripts / 'check_tts.py', bundle)
            manifest.write_text(json.dumps({'files': files[:-1]}), encoding='utf-8')
            run(sys.executable, scripts / 'check_tts.py', bundle, fails=True)


if __name__ == '__main__':
    unittest.main()
