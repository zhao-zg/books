# -*- coding: utf-8 -*-
"""在开发通道各自的互斥任务内检查远端版本，禁止旧任务覆盖新产物。"""

import json
import os
import subprocess
import sys
from pathlib import Path

from version_code import parse_numeric_version, version_code_for


def output(*args):
    return subprocess.check_output(args, encoding='utf-8', timeout=60).strip()


def metadata(*args):
    data = json.loads(output(*args))
    if not isinstance(data, dict):
        raise ValueError('远端开发版清单无效')
    return data


def remote_web():
    # 只允许分支确实不存在时首次发布。网络、鉴权或已有清单读取失败都必须终止。
    if not output('git', 'ls-remote', '--heads', 'origin', 'refs/heads/dev-site'):
        return None
    return metadata('gh', 'api', 'repos/{owner}/{repo}/contents/hot/release.json?ref=dev-site',
                    '-H', 'Accept: application/vnd.github.raw+json')


def remote_apk():
    release = json.loads(output('gh', 'release', 'view', 'dev', '--json', 'isPrerelease,assets'))
    if not release['isPrerelease']:
        raise ValueError('dev 不是预发布，禁止覆盖正式 Release')
    if not release['assets']:
        return None
    return metadata('gh', 'release', 'download', 'dev', '--pattern', 'dev-apk.json', '--output', '-')


def check_version(new, old, apk):
    if new['channel'] != 'dev' or '-dev.' not in new['version']:
        raise ValueError('仅允许发布开发版')
    if apk and new['versionCode'] != version_code_for(new['version']):
        raise ValueError('开发包 versionCode 与版本号不符')
    if old is None:
        return
    if old['channel'] != 'dev' or old['app'] != new['app']:
        raise ValueError('远端开发版通道或应用不匹配')
    if (parse_numeric_version(new['version']) <= parse_numeric_version(old['version']) or
            (apk and new['versionCode'] <= old['versionCode'])):
        raise ValueError(f"禁止重复发布或降级：远端 {old['version']}，当前 {new['version']}，请重新触发开发版构建")


def main(channel):
    if channel not in ('apk', 'web') or not os.environ['GITHUB_REF'].startswith('refs/heads/'):
        raise ValueError('开发版只能从分支发布')
    apk = channel == 'apk'
    path = Path('dev-apk.json' if apk else 'devsite/hot/release.json')
    new = json.loads(path.read_text(encoding='utf-8'))
    check_version(new, remote_apk() if apk else remote_web(), apk)


if __name__ == '__main__':
    main(sys.argv[1])
