#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""开发版版本号计算（四端共用，dev-build 与 Android 构建共用）。

规则：开发版 = X.Y.(1000 + run_number)-dev.<run_number>.<commit8>

- X.Y 沿用当前正式基础线（基础版本必须是正式版 X.Y.Z，Z < 1000）
- run_number：GitHub Actions 的 run_number；要求 1..8999，使 patch 落在 1000..9999 开发号段
- commit8：短 commit（7-40 位十六进制，输出取前 8 位）
- 同一工作流 run_number 递增 → 数字 patch 单调递增，开发通道只升不降；
  下一基础线正式包 X.(Y+1).0 的 patch 为 0，版本比较仍大于开发版。

用法:
  python scripts/dev_version.py 1.7.1 45 b4f032c9
  -> 1.7.1045-dev.45.b4f032c9
"""

from __future__ import annotations

import re
import sys
from typing import Optional, Tuple

BASE_VERSION_RE = re.compile(r'^v?(\d+)\.(\d+)\.(\d+)$')
COMMIT_RE = re.compile(r'^[0-9a-fA-F]{7,40}$')
DEV_PATCH_BASE = 1000
MAX_RUN_NUMBER = 8999


def parse_base_version(base_version: str) -> Tuple[int, int, int]:
    m = BASE_VERSION_RE.match(str(base_version or '').strip())
    if not m:
        raise ValueError('基础版本号必须是正式版 X.Y.Z: %r' % (base_version,))
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if patch >= DEV_PATCH_BASE:
        raise ValueError('基础版本 patch 已进入开发版号段（>=%d）: %s' % (DEV_PATCH_BASE, base_version))
    return major, minor, patch


def make_dev_version(base_version: str, run_number, commit: str) -> str:
    major, minor, _ = parse_base_version(base_version)
    try:
        run = int(str(run_number).strip())
    except (TypeError, ValueError):
        raise ValueError('run_number 必须是正整数: %r' % (run_number,))
    if run < 1 or run > MAX_RUN_NUMBER:
        raise ValueError('run_number 超出范围 1..%d: %s（避免 1000+run 撞入下一号段）' % (MAX_RUN_NUMBER, run))
    commit_clean = str(commit or '').strip().lower()
    if not COMMIT_RE.match(commit_clean):
        raise ValueError('commit 需为 7-40 位十六进制: %r' % (commit,))
    return '%d.%d.%d-dev.%d.%s' % (major, minor, DEV_PATCH_BASE + run, run, commit_clean[:8])


def dev_base_line(version: str) -> str:
    m = re.match(r'^v?(\d+)\.(\d+)\.', str(version or '').strip())
    if not m:
        raise ValueError('无法解析开发版版本号: %r' % (version,))
    return '%s.%s' % (m.group(1), m.group(2))


def main(argv: Optional[list] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 3:
        print('用法: python scripts/dev_version.py <base_version> <run_number> <commit>', file=sys.stderr)
        return 2
    try:
        print(make_dev_version(args[0], args[1], args[2]))
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())