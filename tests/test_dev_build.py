#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scripts/dev_build.py 的基础测试（dry-run / 参数校验 / 启动脚本存在）。"""

import os
import subprocess
import sys
import unittest
from pathlib import Path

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
        import importlib.util

        spec = importlib.util.spec_from_file_location('dev_build_mod_for_test', SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        code = 'import sys; sys.stdout.buffer.write("开发版构建（热更 / 包更）\\n".encode("utf-8"))'
        proc = mod.run_capture([sys.executable, '-c', code])
        self.assertEqual(proc.returncode, 0)
        self.assertEqual((proc.stdout or '').strip(), '开发版构建（热更 / 包更）')


if __name__ == '__main__':
    unittest.main()