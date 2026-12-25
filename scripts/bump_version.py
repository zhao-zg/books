#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""版本号更新脚本（四端共用）。

用法：
  python scripts/bump_version.py hot   # 热更发布：patch + 1（X.Y.Z -> X.Y.(Z+1)）
  python scripts/bump_version.py apk   # APK 发布：minor + 1, patch 归零（X.Y.Z -> X.(Y+1).0）

版本规则（docs/hot-update-redesign.md）：
- 第一、二段 X.Y 为基础包（APK）版本线
- 第三段 Z 为同一基础包内的热更号
"""

from __future__ import annotations

import argparse
import os
import sys
from typing import List, Optional

from build_hot_release import APP_CONFIG, bump_version, read_project_version


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description='提升应用版本号')
    parser.add_argument('kind', choices=['hot', 'apk'], help='hot: 热更（patch+1）；apk: 基础包（minor+1）')
    parser.add_argument('--app', default=None, help='应用名（sg/bible/cx/books），默认取工程目录名')
    parser.add_argument('--project', default=None, help='工程根目录（默认脚本上级目录）')
    args = parser.parse_args(argv)

    project = os.path.abspath(args.project or os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    ns = args.app or os.path.basename(project)
    if ns not in APP_CONFIG:
        print('未知应用目录: %s（可用 --app 指定）' % ns, file=sys.stderr)
        return 2
    old = read_project_version(project, ns)
    result = bump_version(project, ns, args.kind)
    print('%s: %s -> %s (%s)，已更新: %s' % (
        ns, result['old'], result['new'], 'apk' if args.kind == 'apk' else 'hot',
        ', '.join(result['changed']) or '无（值已相同）',
    ))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
