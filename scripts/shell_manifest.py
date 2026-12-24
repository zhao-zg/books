#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""共享应用壳清单生成器（四端逐字节同哈希副本）。

输入完整业务站点目录（`--root`），按应用壳白名单收集业务前端文件（排除内容
目录与基础层文件），生成：
  shell/release.json         schema 1，入口指针（manifest + pack 哈希绑定）
  shell/manifest.json        schema 1，files[{path,sha256,size}]
  shell/packs/<ns>-<ver>.zip 全量应用壳 ZIP（根即应用壳根）
  shell-meta.json            写在站点根（供应用壳读取当前 shellVersion）

shellVersion = 文件列表（path+sha256+size 排序）规范 JSON 的 sha256 前 16 位。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
import zipfile

SCHEMA_RELEASE = 1
SCHEMA_MANIFEST = 1

# 应用壳白名单（站点根下的文件/目录前缀）。与 content_manifest.py 内容规则互斥；未列入的不进壳。
SHELL_INCLUDE_PREFIXES = (
    'index.html', 'manifest.json', 'sw.js', 'js/', 'css/', 'icons/', 'image/', 'img/',
    'images/', 'vendor/', 'fonts/', 'changelog.json', 'config.json', 'bk-disguise.json',
)
# 基础层/站点根文件：不进应用壳包（由启动壳/部署根拥有）
SHELL_EXCLUDE_EXACT = {
    'app_config.json', 'version.json', 'shell-meta.json', 'speedtest.bin',
    '_headers', '_redirects', '.nojekyll', 'release.json', 'sw.js',
}
SHELL_EXCLUDE_PREFIXES = ('functions/', 'shell/', 'content/', 'src_boot/')
# sw.js 归属：旧业务 SW 不进入新应用壳（引导 SW 由启动壳提供），但旧部署根仍保留

def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _dump_json_bytes(data) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def _write_bytes(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


def _rel(path: str, root: str) -> str:
    return os.path.relpath(path, root).replace(os.sep, '/')


def is_shell_path(rel_path: str) -> bool:
    if rel_path in SHELL_EXCLUDE_EXACT:
        return False
    for prefix in SHELL_EXCLUDE_PREFIXES:
        if rel_path.startswith(prefix):
            return False
    for prefix in SHELL_INCLUDE_PREFIXES:
        if rel_path == prefix or rel_path.startswith(prefix):
            return True
    return False


def collect_shell_files(root: str) -> list[dict]:
    files: list[dict] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            abs_path = os.path.join(dirpath, name)
            rel_path = _rel(abs_path, root)
            if not is_shell_path(rel_path):
                continue
            with open(abs_path, 'rb') as f:
                data = f.read()
            files.append({
                'path': rel_path,
                'sha256': _sha256_bytes(data),
                'size': len(data),
            })
    files.sort(key=lambda item: item['path'])
    return files


def shell_version(files: list[dict]) -> str:
    canonical = json.dumps(
        [{'path': f['path'], 'sha256': f['sha256'], 'size': f['size']} for f in files],
        ensure_ascii=False, sort_keys=True, separators=(',', ':'),
    ).encode('utf-8')
    return _sha256_bytes(canonical)[:16]


def _deterministic_zip(path: str, root: str, files: list[dict]) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + '.tmp'
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
        for f in sorted(files, key=lambda item: item['path']):
            zi = zipfile.ZipInfo(f['path'], date_time=(2020, 1, 1, 0, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            with open(os.path.join(root, f['path']), 'rb') as fp:
                zf.writestr(zi, fp.read())
    os.replace(tmp, path)


def build_shell(root: str, out: str, ns: str, platforms: list[str] | None = None,
                min_base_version: str = '1.0.0', content_schema: list[int] | None = None,
                required_capabilities: list[str] | None = None,
                write_meta: bool = True) -> dict:
    """生成应用壳清单与全量 ZIP；返回 release 对象。"""
    root = os.path.abspath(root)
    out = os.path.abspath(out)
    platforms = platforms or ['android', 'web']
    content_schema = content_schema or [1, 2]
    required_capabilities = required_capabilities or []

    files = collect_shell_files(root)
    version = shell_version(files)
    out_rel = _rel(out, root).replace('\\', '/')
    if out_rel.startswith('..'):
        out_rel = 'shell'

    pack_rel = f'packs/{ns}-{version}.zip'
    pack_path = os.path.join(out, pack_rel)
    _deterministic_zip(pack_path, root, files)
    # 只保留当前版本的壳包，避免旧版本包在部署目录中累积
    packs_dir = os.path.join(out, 'packs')
    if os.path.isdir(packs_dir):
        for name in os.listdir(packs_dir):
            if name.endswith('.zip') and name != os.path.basename(pack_path):
                try:
                    os.remove(os.path.join(packs_dir, name))
                except OSError:
                    pass
    with open(pack_path, 'rb') as f:
        pack_bytes = f.read()
    pack_desc = {
        'file': f'{out_rel}/{pack_rel}',
        'sha256': _sha256_bytes(pack_bytes),
        'size': len(pack_bytes),
    }

    now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    manifest_path = os.path.join(out, 'manifest.json')
    try:
        with open(manifest_path, 'r', encoding='utf-8') as f:
            old_manifest = json.load(f)
    except (OSError, ValueError):
        old_manifest = None
    if old_manifest and old_manifest.get('shellVersion') == version:
        stamp = old_manifest.get('generated_at') or now
    else:
        stamp = now

    manifest = {
        'schema': SCHEMA_MANIFEST,
        'namespace': ns,
        'shellVersion': version,
        'platforms': platforms,
        'minBaseVersion': min_base_version,
        'requiredCapabilities': required_capabilities,
        'contentSchema': content_schema,
        'generated_at': stamp,
        'fileCount': len(files),
        'totalSize': sum(f['size'] for f in files),
        'files': files,
    }
    manifest_bytes = _dump_json_bytes(manifest)
    _write_bytes(manifest_path, manifest_bytes)

    release = {
        'schema': SCHEMA_RELEASE,
        'namespace': ns,
        'platforms': platforms,
        'shellVersion': version,
        'builtAt': stamp,
        'minBaseVersion': min_base_version,
        'requiredCapabilities': required_capabilities,
        'contentSchema': content_schema,
        'manifest': {
            'file': f'{out_rel}/manifest.json',
            'sha256': _sha256_bytes(manifest_bytes),
            'size': len(manifest_bytes),
        },
        'pack': pack_desc,
    }
    _write_bytes(os.path.join(out, 'release.json'), _dump_json_bytes(release))

    if write_meta:
        _write_bytes(os.path.join(root, 'shell-meta.json'),
                     _dump_json_bytes({'schema': 1, 'namespace': ns, 'shellVersion': version,
                                       'generatedAt': stamp}))
    return release


def main() -> int:
    parser = argparse.ArgumentParser(description='生成应用壳热更清单 shell/')
    parser.add_argument('--ns', required=True, choices=['sg', 'bible', 'cx', 'books'])
    parser.add_argument('--root', default='output')
    parser.add_argument('--out', default=None)
    parser.add_argument('--platforms', default='android,web')
    parser.add_argument('--min-base-version', default='1.0.0')
    parser.add_argument('--content-schema', default='1,2')
    parser.add_argument('--required-capabilities', default='')
    args = parser.parse_args()
    root = os.path.abspath(args.root)
    out = os.path.abspath(args.out) if args.out else os.path.join(root, 'shell')
    platforms = [p.strip() for p in args.platforms.split(',') if p.strip()]
    content_schema = [int(x) for x in args.content_schema.split(',') if x.strip()]
    caps = [c.strip() for c in args.required_capabilities.split(',') if c.strip()]
    release = build_shell(root, out, args.ns, platforms=platforms,
                          min_base_version=args.min_base_version,
                          content_schema=content_schema,
                          required_capabilities=caps)
    print(f'✓ shell 清单已生成: shellVersion={release["shellVersion"]} '
          f'files={len(release["manifest"]) and json.loads(_read(out))["fileCount"]} '
          f'pack={release["pack"]["size"]}B')
    return 0


def _read(out: str) -> str:
    with open(os.path.join(out, 'manifest.json'), 'r', encoding='utf-8') as f:
        return f.read()


if __name__ == '__main__':
    raise SystemExit(main())
