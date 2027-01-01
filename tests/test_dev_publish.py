# -*- coding: utf-8 -*-
"""离线验证开发版发布门禁，不操作远端。"""

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import check_dev_publish as guard


def release(version):
    return dict(app='demo', channel='dev', version=version, versionCode=guard.version_code_for(version))


class DevPublishTests(unittest.TestCase):
    def test_version_order(self):
        previous = release('1.7.1120-dev.120.1234abcd')
        for apk in (False, True):
            guard.check_version(previous, None, apk)
            guard.check_version(release('1.8.1001-dev.1.1234abcd'), previous, apk)
            for version in ('1.7.1040-dev.40.1234abcd', '1.7.1120-dev.120.aaaaaaaa',
                            '1.6.1200-dev.200.1234abcd', '1.8.0'):
                with self.assertRaises(ValueError):
                    guard.check_version(release(version), previous, apk)
        with self.assertRaises(ValueError):
            guard.check_version(dict(previous, versionCode=1), None, True)

    @patch.object(guard, 'output')
    def test_first_publish_and_read_failures(self, output):
        output.return_value = ''
        self.assertIsNone(guard.remote_web())
        output.return_value = '{"isPrerelease":true,"assets":[]}'
        self.assertIsNone(guard.remote_apk())
        output.return_value = '{"isPrerelease":false,"assets":[]}'
        with self.assertRaises(ValueError):
            guard.remote_apk()
        for get, existing in ((guard.remote_web, 'sha refs/heads/dev-site'),
                              (guard.remote_apk, '{"isPrerelease":true,"assets":[{}]}')):
            old = release('1.7.1001-dev.1.1234abcd')
            output.side_effect = [existing, json.dumps(old)]
            self.assertEqual(get(), old)
            output.side_effect = [existing, 'null']
            with self.assertRaises(ValueError):
                get()
            output.side_effect = [existing, subprocess.CalledProcessError(1, 'gh')]
            with self.assertRaises(subprocess.CalledProcessError):
                get()

    @patch.dict(os.environ, GITHUB_REF='refs/tags/v1.7.0')
    def test_tag_rejected(self):
        for channel in ('web', 'apk'):
            with self.assertRaises(ValueError):
                guard.main(channel)

    def test_workflow_contract(self):
        workflows = ROOT / '.github/workflows'
        dev = yaml.safe_load((workflows / 'dev-build.yml').read_bytes())
        self.assertNotIn('concurrency', dev)
        web, apk = dev['jobs']['dev-web'], dev['jobs']['dev-apk']
        self.assertNotEqual(web['concurrency']['group'], apk['concurrency']['group'])
        self.assertFalse(apk['concurrency']['cancel-in-progress'])
        self.assertIn('check_dev_publish.py web', web['steps'][-2]['run'])
        self.assertTrue(apk['with']['dev_build'])
        android = yaml.safe_load((ROOT / apk['uses']).read_bytes())
        # PyYAML 的 YAML 1.1 解析器将 on 识别为 True。
        triggers = android.get('on', android.get(True))
        self.assertEqual(set(dev.get('on', dev.get(True))), {'workflow_dispatch'})
        for job, mode in ((web, 'web'), (apk, 'apk')):
            self.assertIn("github.ref_type == 'branch'", job['if'])
            self.assertIn("inputs.mode == 'both'", job['if'])
            self.assertIn("inputs.mode == '%s'" % mode, job['if'])
        self.assertEqual(set(triggers), {'push', 'workflow_call'})
        self.assertEqual(triggers['push'], {'tags': ['v[0-9]+.[0-9]+.[0-9]+']})
        site = android['jobs']['deploy-site']
        self.assertEqual(site['needs'], 'build')
        self.assertIn('!inputs.dev_build', site['if'])
        self.assertIn("startsWith(github.ref, 'refs/tags/v')", site['if'])
        deploy = yaml.safe_load((ROOT / site['uses']).read_bytes())
        self.assertEqual(set(deploy.get('on', deploy.get(True))), {'workflow_call'})
        steps = android['jobs']['build']['steps']
        for step in steps:
            if 'refs/tags/' in step.get('if', ''):
                self.assertIn('!inputs.dev_build', step['if'])
        script = '\n'.join(step.get('run', '') for step in steps)
        self.assertLess(script.index('"$APKSIGNER" verify'), script.index('check_dev_publish.py apk'))
        self.assertLess(script.index('check_dev_publish.py apk'), script.index('gh release upload dev'))
        self.assertIn("'runId': int(os.environ['GITHUB_RUN_ID'])", script)


if __name__ == '__main__':
    unittest.main()
