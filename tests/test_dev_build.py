#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/dev_build.py 的基础测试（dry-run / 参数校验 / 启动脚本存在）。"""

import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'dev_build.py'


def run_dev_build(*args):
    env = dict(os.environ)
    env['PYTHONIOENCODING'] = 'utf-8'
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=str(ROOT), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding='utf-8', errors='replace',
    )


class DevBuildScriptTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('dev_build_mod_for_test', SCRIPT)
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)
        quiet = mock.patch.object(self.mod, 'out')
        quiet.start()
        self.addCleanup(quiet.stop)

    def test_default_or_interrupted_input(self):
        with mock.patch('builtins.input', return_value=' '), mock.patch.object(self.mod, 'trigger') as trigger:
            self.assertEqual(self.mod.main(['--ref', 'main', '--dry-run']), 0)
            self.assertEqual(trigger.call_args.args[2], 'both')
        for exc in (EOFError, KeyboardInterrupt):
            with mock.patch('builtins.input', side_effect=exc), mock.patch.object(self.mod, 'trigger') as trigger:
                self.assertEqual(self.mod.main(['--yes']), 130)
                trigger.assert_not_called()

    def test_only_follow_explicit_dispatch_url(self):
        for stdout, expected in [('https://github.com/org/repo/actions/runs/123\n', 123), ('', None)]:
            reply = subprocess.CompletedProcess([], 0, stdout, '')
            with mock.patch.object(self.mod, 'run_capture', return_value=reply) as capture:
                ok, info = self.mod.trigger('gh', 'main', 'both', False)
                self.assertTrue(ok)
                self.assertEqual((info or {}).get('databaseId'), expected)
                capture.assert_called_once()

    def test_wait_and_download_errors_propagate(self):
        m = self.mod
        with mock.patch.object(m, 'check_branch_state', return_value=True), \
             mock.patch.object(m.shutil, 'which', return_value='gh'), \
             mock.patch.object(m, 'gh_ready', return_value=True), \
             mock.patch.object(m, 'trigger', return_value=(True, None)) as trigger, \
             mock.patch.object(m, 'wait_run', return_value=True) as wait, \
             mock.patch.object(m, 'download_apk', return_value=False) as download:
            args = ['--ref', 'main', '--mode', 'apk']
            self.assertEqual(m.main(args + ['-y', '--download']), 1)
            wait.assert_not_called()
            download.assert_not_called()
            trigger.return_value = (True, {'databaseId': 42})
            with mock.patch('builtins.input', side_effect=['y', '']):
                self.assertEqual(m.main(args + ['--wait']), 1)
            download.assert_called_once_with('gh', 'apk', False, 42)

    def test_verify_rolling_release_before_replacing_local_apk(self):
        m = self.mod
        apk = m.dev_apk_name()
        payload = b'new APK'
        meta = dict(app=m.NS, channel='dev', file=apk, runId=42, size=len(payload),
                    sha256=hashlib.sha256(payload).hexdigest())

        def fake_download(cmd):
            dest = Path(cmd[cmd.index('--dir') + 1])
            (dest / apk).write_bytes(payload)
            (dest / 'dev-apk.json').write_text(json.dumps(meta), encoding='utf-8')
            return subprocess.CompletedProcess(cmd, 0)

        with tempfile.TemporaryDirectory() as temp, mock.patch.object(m, 'PROJECT', Path(temp)), \
             mock.patch.object(m, 'run_capture', side_effect=fake_download):
            local = Path(temp) / apk
            local.write_bytes(b'old APK')
            self.assertFalse(m.download_apk('gh', 'apk', False, 41))
            with mock.patch.dict(meta, sha256='0' * 64):
                self.assertFalse(m.download_apk('gh', 'apk', False, 42))
            self.assertEqual(local.read_bytes(), b'old APK')
            self.assertTrue(m.download_apk('gh', 'apk', False, 42))
            self.assertEqual(local.read_bytes(), payload)

    def test_web_download_rejected_before_dispatch(self):
        p = run_dev_build('--mode', 'web', '--download', '--dry-run')
        self.assertEqual(p.returncode, 2)
        self.assertNotIn('workflow run', p.stdout)

    def test_dry_run_apk_prints_commands(self):
        p = run_dev_build('--mode', 'apk', '--ref', 'main', '--dry-run', '--wait', '--download')
        self.assertEqual(p.returncode, 0, p.stderr or p.stdout)
        self.assertIn('workflow run dev-build.yml', p.stdout)
        self.assertIn('mode=apk', p.stdout)
        self.assertIn('gh', p.stdout)
        self.assertIn('release download dev', p.stdout)
        self.assertIn('dev-apk.json', p.stdout)

    def test_dry_run_both_and_web_modes(self):
        for mode in ('both', 'web'):
            p = run_dev_build('--mode', mode, '--ref', 'main', '--dry-run')
            self.assertEqual(p.returncode, 0, p.stderr or p.stdout)
            self.assertIn('mode=' + mode, p.stdout)
            if mode == 'both':
                self.assertIn('dev-site', p.stdout)
                self.assertIn('dev 预发布', p.stdout)
            if mode == 'web':
                self.assertNotIn('release download dev', p.stdout)

    def test_invalid_mode_rejected(self):
        p = run_dev_build('--mode', 'nope', '--dry-run')
        self.assertNotEqual(p.returncode, 0)

    def test_launcher_and_dev_version_present(self):
        src = SCRIPT.read_text(encoding='utf-8')
        self.assertIn('dev-build.yml', src)
        self.assertIn('workflow_dispatch', src)
        self.assertTrue((ROOT / 'dev-build.bat').is_file(), '项目根目录应有 dev-build.bat 启动脚本')
        bat = (ROOT / 'dev-build.bat').read_text(encoding='ascii', errors='replace')
        self.assertIn('scripts\\dev_build.py', bat)
        self.assertIn('pause', bat)
        self.assertTrue((ROOT / 'scripts' / 'dev_version.py').is_file())

    def test_run_capture_decodes_utf8_output(self):
        """gh 输出是 UTF-8：Windows 中文版若用默认 GBK 解码，subprocess 读线程会抛 UnicodeDecodeError。"""
        code = 'import sys; sys.stdout.buffer.write("开发版构建（热更 / 包更）\\n".encode("utf-8"))'
        proc = self.mod.run_capture([sys.executable, '-c', code])
        self.assertEqual(proc.returncode, 0)
        self.assertEqual((proc.stdout or '').strip(), '开发版构建（热更 / 包更）')


if __name__ == '__main__':
    unittest.main()
