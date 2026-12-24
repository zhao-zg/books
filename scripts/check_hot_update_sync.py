#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""校验热更共享文件（脚本 / 启动壳 / 共享 JS）与 sync_manifest.json 一致。

四端（sg/bible/cx/books）各自保存同内容的共享文件与同一份清单；
改动任一共享文件后需同步四端并更新清单，保证四处同哈希。
退出码 0 = 全部一致，1 = 存在缺失或哈希不符。
"""
from __future__ import annotations

import hashlib
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MANIFEST = os.path.join(ROOT, 'scripts', 'sync_manifest.json')


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def check() -> list[str]:
    errors: list[str] = []
    if not os.path.isfile(MANIFEST):
        return [f'缺少 {MANIFEST}']
    with open(MANIFEST, 'r', encoding='utf-8') as f:
        expected = json.load(f).get('files', {})
    for rel, want in sorted(expected.items()):
        path = os.path.join(ROOT, rel)
        if not os.path.isfile(path):
            errors.append(f'缺少共享文件: {rel}')
            continue
        got = sha256_file(path)
        if got != want:
            errors.append(f'哈希不一致: {rel} (期望 {want[:12]}… 实际 {got[:12]}…)')
    return errors


def main() -> int:
    errors = check()
    if errors:
        print('✗ 热更共享文件同步校验失败:')
        for e in errors:
            print('  - ' + e)
        return 1
    with open(MANIFEST, 'r', encoding='utf-8') as f:
        n = len(json.load(f).get('files', {}))
    print(f'✓ 热更共享文件同步校验通过（{n} 个文件）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
