#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""版本号 → Android versionCode 统一换算（四端共用，正式版与开发版同一公式）。

公式：major * 1_000_000 + minor * 10_000 + patch

- 正式版 X.Y.Z：0 <= Z < 1000（bump_version 会拒绝进入 1000 及以上）
- 开发版 X.Y.(1000 + run_number)-dev.<run>.<commit>：patch 落在 1000..9999 开发号段

数值关系：
- 旧公式 major*10000 + minor*100 + patch 的已安装正式包（如 1.7.1 -> 10701）
  可被新公式正式包（1,070,001）或开发包（1,071,045）覆盖升级；
- 同一基础线的正式包 patch < 1000 恒小于开发包 patch >= 1000；
- 下一基础线正式包 X.(Y+1).0（1,080,000）恒大于当前基础线开发包（< 1,080,000）。

用法:
  python scripts/version_code.py 1.7.1                      # -> 1070001
  python scripts/version_code.py 1.7.1045-dev.45.b4f032c9   # -> 1071045
"""

from __future__ import annotations

import re
import sys
from typing import Optional, Tuple

VERSION_RE = re.compile(r'^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$')
MAX_PATCH = 9999
# Android versionCode 上限 2^31-1，留出余量
MAX_VERSION_CODE = 2_100_000_000


def parse_numeric_version(version: str) -> Tuple[int, int, int]:
    """解析版本号数字部分（忽略 -dev.xx / +build 等后缀）。"""
    m = VERSION_RE.match(str(version or '').strip())
    if not m:
        raise ValueError('版本号格式非法（应为 X.Y.Z 或 X.Y.Z-...）: %r' % (version,))
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if patch > MAX_PATCH:
        raise ValueError('patch 超出上限 %d: %s' % (MAX_PATCH, version))
    return major, minor, patch


def version_code_for(version: str) -> int:
    major, minor, patch = parse_numeric_version(version)
    code = major * 1_000_000 + minor * 10_000 + patch
    if code <= 0 or code > MAX_VERSION_CODE:
        raise ValueError('versionCode 超出合法范围: %d（版本 %s）' % (code, version))
    return code


def main(argv: Optional[list] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1:
        print('用法: python scripts/version_code.py <version>', file=sys.stderr)
        return 2
    try:
        print(version_code_for(args[0]))
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())