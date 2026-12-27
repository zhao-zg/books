#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""根据当前版本号与最近 APK 标签判定发布类型。

规则（见 docs/hot-update-redesign.md）：
- 版本号 X.Y.Z：X.Y 为 APK 基础包版本线，Z 为同基础包内的热更号。
- 最近 APK 标签从 git tag（vX.Y.Z）中取版本号最大者：
  - 基础包相同且当前 Z 更大 -> hot（同基础线走热更；release.bat 仍创建 tag 以同时构建同版本 APK）
  - 基础包提升且当前 Z 为 0 -> apk（包更，创建 tag 触发 CI 构建 APK）
  - 当前版本等于最近标签 -> apk（重发该 APK）
  - 当前版本更旧、或提升基础包但 Z 不为 0 -> 报错
  - 没有任何有效标签时：Z 为 0 按 apk、否则按 hot
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from typing import Optional, Tuple

TAG_RE = re.compile(r'^v(\d+)\.(\d+)\.(\d+)$')


def parse_version(text: str) -> Tuple[int, int, int]:
    m = re.match(r'^(\d+)\.(\d+)\.(\d+)$', (text or '').strip())
    if not m:
        raise ValueError('版本号格式非法（应为 X.Y.Z）: %s' % text)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def parse_tag(tag: str) -> Optional[Tuple[int, int, int]]:
    m = TAG_RE.match((tag or '').strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def classify_versions(version: str, latest_version: Optional[str] = None) -> Tuple[str, Optional[str]]:
    """纯函数：根据当前版本和最近 APK 版本号判定 hot/apk。"""
    cur = parse_version(version)
    if latest_version is None:
        return ('apk' if cur[2] == 0 else 'hot'), None
    lv = parse_version(latest_version)
    if cur == lv:
        return 'apk', latest_version
    if cur[:2] == lv[:2]:
        if cur[2] > lv[2]:
            return 'hot', latest_version
        raise ValueError(
            '当前版本 %s 低于最近 APK 标签 v%s（同一基础包 %d.%d 的版本号必须递增）'
            % (version, latest_version, cur[0], cur[1])
        )
    if cur[:2] > lv[:2]:
        if cur[2] != 0:
            raise ValueError(
                '当前版本 %s 提升了基础包，但第三段不为 0；请使用 %d.%d.0（可运行 python scripts/bump_version.py apk）'
                % (version, cur[0], cur[1])
            )
        return 'apk', latest_version
    raise ValueError('当前版本 %s 低于最近 APK 标签 v%s' % (version, latest_version))


def latest_apk_tag(project: str) -> Optional[Tuple[Tuple[int, int, int], str]]:
    try:
        out = subprocess.check_output(['git', 'tag', '--list', 'v*'], cwd=project)
    except (OSError, subprocess.CalledProcessError) as exc:
        raise RuntimeError('读取 git tag 失败: %s' % exc)
    if isinstance(out, bytes):
        out = out.decode('utf-8', 'replace')
    best = None
    for line in out.splitlines():
        tag = line.strip()
        ver = parse_tag(tag)
        if ver is None:
            continue
        if best is None or ver > best[0]:
            best = (ver, tag)
    return best


def classify(project: str, version: str) -> Tuple[str, Optional[str]]:
    latest = latest_apk_tag(project)
    if latest is None:
        return classify_versions(version, None)
    # 统一以不带 v 的版本号形式传入
    return classify_versions(version, latest[1][1:])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='判定版本发布类型（hot/apk）')
    parser.add_argument('--version', required=True, help='当前版本号 X.Y.Z')
    parser.add_argument('--project', default=None, help='工程根目录（默认脚本上级目录）')
    args = parser.parse_args(argv)
    project = os.path.abspath(args.project or os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    try:
        kind, latest = classify(project, args.version)
    except (ValueError, RuntimeError) as exc:
        print('✗ %s' % exc, file=sys.stderr)
        return 2
    print('%s %s' % (kind, ('v' + latest) if latest else '-'))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
