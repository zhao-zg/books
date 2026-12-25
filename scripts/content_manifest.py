#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""共享内容清单生成器（四端逐字节同哈希副本）。

读取完整业务站点目录（`--root`），按命名空间内容规则扫描业务数据文件，生成
`content/release.json` → `content/manifest.json` → `content/manifests/<group>.json`
哈希链，并生成 `content/seed-content.zip`（APK 首装离线内容种子）；
满足阈值的内容分组同时生成 `content/packs/<group>.zip`（manifest.packs）。

协议字段见 docs/hot-update-design.md §4.2：
  release.json   schema 1，绑定 manifest 的 sha256+size
  manifest.json  schema 2，shards[] + packs[]
  分片清单        schema 1，items[{id,file,sha256,size}]
  dataVersion    内容树（file+sha256+size 排序）规范 JSON 的 sha256 前 16 位
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import zipfile
from datetime import datetime, timezone

SCHEMA_RELEASE = 1
SCHEMA_MANIFEST = 2
SCHEMA_SHARD = 1

# 内容分组打包阈值：分片条目数 ≥ 4 且总字节 ≥ 64KB 时生成 zip 整包，
# 供内容引擎在“整包比逐文件更省请求/流量”时走 pack 通道。
PACK_MIN_COUNT = 4
PACK_MIN_BYTES = 64 * 1024

# 各端内容路径规则（与 shell_manifest.py 的 SHELL_INCLUDE 互斥）
# 额外资源大包（如 cx resource-packs/*.zip 合辑包、sg R2 资源包、bible 多译本/逐词解析）
# 不进入内容热更/种子，仍由各端独立的大包下载与在线缓存流程管理。
# sg 的简谱数据属于应用内容，随 songs 一起进入内容热更/种子。
_CONTENT_DIRS = {
    'sg': ('songs', 'jianpu'),
    'bible': ('data',),
    'cx': ('data',),
    'books': ('data', 'books'),
}
_CONTENT_FILES = {
    'sg': ('resource-packs.json',),
    'bible': (),
    'cx': ('trainings.json', 'resource-packs.json'),
    'books': (),
}
# 仅匹配特定目录名（cx 的训练批次目录 YYYY-MM）
_TRAINING_DIR_RE = re.compile(r'^\d{4}-\d{2}$')


def _packed_training_paths(root: str) -> set[str]:
    """cx: 已由 resource-packs 合辑管理的历史训练目录不进入内容热更。

    历史训练批次走合辑 zip 独立下载（资源包通道），只有未合辑的近期批次
    才通过内容热更增量更新；判定依据是输出目录里的 resource-packs.json。
    """
    try:
        with open(os.path.join(root, 'resource-packs.json'), 'r', encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError):
        return set()
    packed: set[str] = set()
    for pack in data.get('packs') or []:
        for training in pack.get('trainings') or []:
            path = (training.get('path') or '').strip().strip('/')
            if path and '/' not in path:
                packed.add(path)
    return packed


def _cx_latest_limit(root: str) -> int:
    """cx: 读取项目 config.yaml 的 max_latest_trainings（缺省 7，与 main.py 一致）。"""
    base = os.path.abspath(root)
    for cfg_dir in (os.path.dirname(base), os.path.dirname(os.path.dirname(base))):
        cfg = os.path.join(cfg_dir, 'config.yaml')
        try:
            with open(cfg, 'r', encoding='utf-8') as f:
                text = f.read()
        except OSError:
            continue
        m = re.search(r'(?m)^\s*max_latest_trainings:\s*(\d+)', text)
        if m:
            return int(m.group(1))
        break
    return 7


def _cx_excluded_training_paths(root: str) -> set[str]:
    """cx: 不进入内容热更的日期训练目录（与 APK 内嵌范围保持一致）。

    仅保留最新 max_latest_trainings 个训练批次；历史批次由 resource-packs 合辑包
    或站点在线获取，避免内容种子/热更膨胀（整改前 APK 同样只内置最近批次）。
    """
    excluded = set(_packed_training_paths(root))
    try:
        names = [n for n in os.listdir(root)
                 if _TRAINING_DIR_RE.match(n) and os.path.isdir(os.path.join(root, n))]
    except OSError:
        names = []
    names.sort(reverse=True)
    limit = max(0, _cx_latest_limit(root))
    excluded.update(names[limit:])
    return excluded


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


def _safe_group(group: str) -> str:
    return re.sub(r'[^A-Za-z0-9._-]+', '__', group).strip('_') or 'group'


def _is_content_path(ns: str, rel_path: str, cx_packed: set[str] | None = None) -> bool:
    """判断站点根相对路径是否属于内容（与 shell_manifest.py 保持一致）。"""
    parts = rel_path.split('/')
    top = parts[0]
    if ns == 'bible':
        if top != 'data':
            return False
        if len(parts) >= 2 and parts[1] == 'parsing':
            return False  # 逐词解析按需在线下载缓存（与 prune_apk_data 同规则）
        if len(parts) >= 4 and parts[1] == 'bible':
            return False  # 多译本子目录按需在线下载缓存；仅主译本 66 卷进入热更
        return True
    if ns == 'sg':
        return top in _CONTENT_DIRS['sg'] or (len(parts) == 1 and top in _CONTENT_FILES['sg'])
    if ns == 'cx':
        if top == 'data':
            return True
        if len(parts) == 1 and top in _CONTENT_FILES['cx']:
            return True
        if _TRAINING_DIR_RE.match(top):
            return top not in (cx_packed or set())
        return False
    if ns == 'books':
        if top in ('data', 'books'):
            return True
        if top == 'zl-data':
            # 批量书籍（zl-data 系列目录）由书籍数据管理器独立下载，不进入内容热更
            # 与种子；仅保留索引和系列分片清单（供下载器读取）。
            if len(parts) == 1:
                return False
            return parts[1] == 'books-index.json' or parts[1] == 'manifests'
        return False
    if top in _CONTENT_DIRS.get(ns, ()):
        return True
    if len(parts) == 1 and top in _CONTENT_FILES.get(ns, ()):
        return True
    return False


def _group_for(ns: str, rel_path: str) -> str:
    parts = rel_path.split('/')
    if ns == 'sg':
        return 'songs' if parts[0] == 'songs' else ('jianpu' if parts[0] == 'jianpu' else 'packs')
    if ns == 'bible':
        if len(parts) >= 3 and parts[0] == 'data' and parts[1] == 'bible':
            return 'bible/' + parts[2]
        if len(parts) >= 2 and parts[0] == 'data' and parts[1] == 'parsing':
            return 'parsing'
        return 'meta'
    if ns == 'cx':
        if _TRAINING_DIR_RE.match(parts[0]):
            return parts[0]
        if parts[0] == 'data':
            return 'bible'
        if parts[0] == 'resource-packs':
            return 'resource-packs'
        return 'meta'
    if ns == 'books':
        if parts[0] == 'zl-data':
            # zl-data 下：packs/manifests/索引归对应组，系列目录按系列分组
            if len(parts) == 1:
                return 'zl-index'
            sub = parts[1]
            if sub in ('packs', 'manifests') or sub.endswith('.json'):
                return 'zl-index'
            return 'zl-data/' + sub
        if parts[0] == 'data':
            return 'bible'
        return 'books'
    return 'default'


def _excluded_from_content(ns: str, rel_path: str) -> bool:
    """内容中不参与增量发布的派生文件（种子打包同样跳过）。"""
    if ns == 'books':
        # zl-data/packs 是可选大包通道（单独 packs 清单）；release/manifest 由构建生成
        if rel_path.startswith('zl-data/packs/'):
            return True
        if rel_path in ('zl-data/release.json', 'zl-data/manifest.json'):
            return True
    return False


def collect_items(root: str, ns: str) -> dict[str, list[dict]]:
    """扫描站点根，返回 group -> items（按 file 排序）。"""
    groups: dict[str, list[dict]] = {}
    cx_packed = _cx_excluded_training_paths(root) if ns == 'cx' else None
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            abs_path = os.path.join(dirpath, name)
            rel_path = _rel(abs_path, root)
            if not _is_content_path(ns, rel_path, cx_packed) or _excluded_from_content(ns, rel_path):
                continue
            with open(abs_path, 'rb') as f:
                data = f.read()
            group = _group_for(ns, rel_path)
            groups.setdefault(group, []).append({
                'id': rel_path,
                'file': rel_path,
                'sha256': _sha256_bytes(data),
                'size': len(data),
            })
    for group in groups:
        groups[group].sort(key=lambda item: item['file'])
    return dict(sorted(groups.items(), key=lambda kv: kv[0]))


def content_version(groups: dict[str, list[dict]]) -> str:
    """内容树哈希：所有条目 path+sha256+size 排序后的规范 JSON sha256 前 16 位。"""
    entries = []
    for items in groups.values():
        for item in items:
            entries.append({
                'file': item['file'],
                'sha256': item['sha256'],
                'size': item['size'],
            })
    entries.sort(key=lambda e: (e['file'], e['sha256'], e['size']))
    canonical = json.dumps(entries, ensure_ascii=False, sort_keys=True,
                           separators=(',', ':')).encode('utf-8')
    return _sha256_bytes(canonical)[:16]


def _deterministic_zip(path: str, entries: list[tuple[str, str]]) -> None:
    """写确定性 ZIP（条目固定时间戳/顺序），entries = [(arcname, abs_path)]。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + '.tmp'
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
        for arcname, abs_path in sorted(entries, key=lambda e: e[0]):
            zi = zipfile.ZipInfo(arcname, date_time=(2020, 1, 1, 0, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            with open(abs_path, 'rb') as f:
                zf.writestr(zi, f.read())
    os.replace(tmp, path)


def build_content(root: str, out: str, ns: str, include_seed_zip: bool = True) -> dict:
    """生成 content/ 发布链；返回生成的 manifest 对象。"""
    root = os.path.abspath(root)
    out = os.path.abspath(out)
    groups = collect_items(root, ns)
    data_version = content_version(groups)

    out_rel = _rel(out, root).replace('\\', '/')
    if out_rel.startswith('..'):
        out_rel = 'content'

    # 分片清单（items 按组写入文件）
    shards = []
    shard_payloads = {}
    for group, items in groups.items():
        shard_obj = {
            'schema': SCHEMA_SHARD,
            'group': group,
            'items': items,
        }
        shard_bytes = _dump_json_bytes(shard_obj)
        shard_rel = f'manifests/{_safe_group(group)}.json'
        shards.append({
            'group': group,
            'file': shard_rel,
            'sha256': _sha256_bytes(shard_bytes),
            'size': len(shard_bytes),
            'count': len(items),
            'totalSize': sum(item['size'] for item in items),
        })
        shard_payloads[shard_rel] = shard_bytes

    total_size = sum(item['size'] for items in groups.values() for item in items)

    # 分组整包（packs）：减少整组更新时的请求数；派生文件，不进入 dataVersion。
    packs = []
    packs_dir = os.path.join(out, 'packs')
    for group, items in groups.items():
        group_size = sum(item['size'] for item in items)
        if len(items) < PACK_MIN_COUNT or group_size < PACK_MIN_BYTES:
            continue
        pack_rel = f'packs/{_safe_group(group)}.zip'
        pack_abs = os.path.join(out, pack_rel)
        entries = [(item['file'], os.path.join(root, item['file'])) for item in items]
        _deterministic_zip(pack_abs, entries)
        with open(pack_abs, 'rb') as f:
            pack_bytes = f.read()
        packs.append({
            'group': group,
            'file': pack_rel,
            'sha256': _sha256_bytes(pack_bytes),
            'size': len(pack_bytes),
            'count': len(items),
        })
    if os.path.isdir(packs_dir):
        keep = {os.path.basename(p['file']) for p in packs}
        for name in os.listdir(packs_dir):
            if name.endswith('.zip') and name not in keep:
                try:
                    os.remove(os.path.join(packs_dir, name))
                except OSError:
                    pass

    # 幂等：内容未变沿用旧 publishedAt / generated_at
    old_manifest = None
    old_release = None
    manifest_path = os.path.join(out, 'manifest.json')
    release_path = os.path.join(out, 'release.json')
    try:
        with open(manifest_path, 'r', encoding='utf-8') as f:
            old_manifest = json.load(f)
    except (OSError, ValueError):
        old_manifest = None
    try:
        with open(release_path, 'r', encoding='utf-8') as f:
            old_release = json.load(f)
    except (OSError, ValueError):
        old_release = None
    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    stable_since = None
    if old_release and old_release.get('dataVersion') == data_version:
        stable_since = old_release.get('publishedAt')
    if not stable_since and old_manifest and old_manifest.get('dataVersion') == data_version:
        stable_since = old_manifest.get('generated_at')
    stamp = stable_since or now

    manifest = {
        'schema': SCHEMA_MANIFEST,
        'namespace': ns,
        'dataVersion': data_version,
        'generated_at': stamp,
        'base': 'site',
        'totalItems': sum(len(items) for items in groups.values()),
        'totalSize': total_size,
        'shards': shards,
        'packs': packs,
    }
    manifest_bytes = _dump_json_bytes(manifest)
    _write_bytes(manifest_path, manifest_bytes)

    release = {
        'schema': SCHEMA_RELEASE,
        'namespace': ns,
        'dataVersion': data_version,
        'publishedAt': stamp,
        'manifest': {
            'file': f'{out_rel}/manifest.json',
            'sha256': _sha256_bytes(manifest_bytes),
            'size': len(manifest_bytes),
        },
    }
    release_bytes = _dump_json_bytes(release)
    _write_bytes(release_path, release_bytes)

    for shard_rel, shard_bytes in shard_payloads.items():
        _write_bytes(os.path.join(out, shard_rel), shard_bytes)

    if include_seed_zip:
        seed_path = os.path.join(out, 'seed-content.zip')
        prefix = out_rel.rstrip('/')
        entries = []
        for name, data in (
            ('release.json', release_bytes),
            ('manifest.json', manifest_bytes),
        ):
            tmp_file = os.path.join(out, '.seed-' + name)
            _write_bytes(tmp_file, data)
            entries.append((f'{prefix}/{name}', tmp_file))
        for shard_rel, shard_bytes in shard_payloads.items():
            tmp_file = os.path.join(out, '.seed-' + shard_rel.replace('/', '__'))
            _write_bytes(tmp_file, shard_bytes)
            entries.append((f'{prefix}/{shard_rel}', tmp_file))
        for items in groups.values():
            for item in items:
                abs_file = os.path.join(root, item['file'])
                entries.append((item['file'], abs_file))
        _deterministic_zip(seed_path, entries)
        for _arc, tmp in entries:
            if os.path.basename(tmp).startswith('.seed-'):
                try:
                    os.remove(tmp)
                except OSError:
                    pass

    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description='生成内容热更清单 content/')
    parser.add_argument('--ns', required=True, choices=['sg', 'bible', 'cx', 'books'])
    parser.add_argument('--root', default='output')
    parser.add_argument('--out', default=None)
    parser.add_argument('--no-seed-zip', action='store_true')
    args = parser.parse_args()
    root = os.path.abspath(args.root)
    out = os.path.abspath(args.out) if args.out else os.path.join(root, 'content')
    manifest = build_content(root, out, args.ns, include_seed_zip=not args.no_seed_zip)
    print(f'✓ content 清单已生成: dataVersion={manifest["dataVersion"]} '
          f'shards={len(manifest["shards"])} items={manifest["totalItems"]}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
