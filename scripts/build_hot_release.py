#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一热更发布清单构建脚本（四端共用）。

设计文档：docs/hot-update-redesign.md
- 扫描 output/ 下应纳入热更的文件（排除大资源、旧热更目录、version.json、hot/ 自身等）
- 计算相对路径、大小、sha256
- 生成 output/hot/manifest.json 与 output/hot/release.json
- 同一份排除规则用于 APK 打包前裁剪（prune_output_for_apk）

用法：
  python scripts/build_hot_release.py            # 构建清单（main.py 末尾自动调用）
  python scripts/build_hot_release.py --prune-apk # 裁剪 output/（仅保留热更文件），用于 cap sync
  python scripts/build_hot_release.py --dev --run-number 45 --commit b4f032c9 [--stage-dir devsite]
      # 开发版热更清单：channel=dev，版本 X.Y.(1000+run)-dev.<run>.<commit8>；可同时整理发布目录
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
from typing import Any, Dict, Iterable, List, Optional, Set

try:
    from .dev_version import dev_base_line, make_dev_version
except ImportError:  # 以脚本方式运行或在测试中直接导入 scripts 目录
    from dev_version import dev_base_line, make_dev_version

SCHEMA_RELEASE = 1
SCHEMA_MANIFEST = 1

TRAINING_DIR_RE = re.compile(r'^\d{4}-\d{2}$')
SEMVER_RE = re.compile(r'^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$')

APP_CONFIG: Dict[str, Dict[str, Any]] = {
    'sg': {
        'name': '诗歌',
        'version_files': [('package.json', 'version')],
        'auto_check_default': True,
        'legacy_auto_key': 'cx_auto_check_update',
        'legacy_auto_default': True,
        'site_urls': [
            'https://sg.1189.dpdns.org/',
            'https://sg.07170501.xyz/',
            'https://sg.zhaozg.dpdns.org/',
            'https://sg.zzgxxx.eu.org/',
        ],
    },
    'bible': {
        'name': '圣经',
        'version_files': [('app_config.json', 'version'), ('package.json', 'version')],
        'auto_check_default': False,
        'legacy_auto_key': 'cx_auto_check_update',
        'legacy_auto_default': False,
        'site_urls': [
            'https://bible.1189.dpdns.org/',
            'https://bible.07170501.xyz/',
        ],
    },
    'cx': {
        'name': '晨兴',
        'version_files': [('app_config.json', 'version')],
        'auto_check_default': False,
        'legacy_auto_key': 'cx_auto_check_update',
        'legacy_auto_default': False,
        'site_urls': [
            'https://cx.1189.dpdns.org/',
            'https://cx.07170501.xyz/',
        ],
    },
    'books': {
        'name': '书报',
        'version_files': [('app_config.json', 'version')],
        'auto_check_default': False,
        'legacy_auto_key': 'bk_auto_check_update',
        'legacy_auto_default': False,
        'site_urls': [
            'https://books.1189.dpdns.org/',
            'https://books.07170501.xyz/',
        ],
    },
}

# 站点部署/服务端文件，不属于客户端热更内容
GENERIC_EXCLUDE_EXACT = {
    'version.json',
    '_headers',
    '_redirects',
    '.nojekyll',
    '.trainings_fingerprint',
    # Capacitor `cap sync` 在原生 webDir（assets/public）写入的桥接文件，
    # 不属于热更内容，否则 APK 校验清单时会误报“清单缺少文件”
    'cordova.js',
    'cordova_plugins.js',
    'capacitor.config.json',
}
GENERIC_EXCLUDE_PREFIXES = ('hot/', 'functions/', 'app/')
LEGACY_HOT_DIRS = ('app', 'content', 'shell')
LEGACY_HOT_FILES = ('shell-meta.json',)

# 旧版 /app/ 范围安装的 PWA 兼容跳转页：新方案已回归根路径，这里引导旧用户回根入口。
LEGACY_APP_INDEX_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="0;url=../">
<title>正在进入新版…</title>
</head>
<body>
<p style="text-align:center;margin-top:40px;font-family:sans-serif;">
正在进入新版，如未自动跳转请<a id="go" href="../">点此进入</a>。
</p>
<script>
(function () {
  var target = '../' + (location.search || '') + (location.hash || '');
  if (location.replace) { location.replace(target); }
})();
</script>
</body>
</html>
"""

# 旧 /app/sw.js 迁移：只清理旧 v2 热更缓存（cu-*），保留 v3 hot-* 与业务缓存，注销自身并让旧页面回到根入口。
LEGACY_APP_SW_JS = """/* 旧 /app/ scope 引导壳迁移脚本：清理旧缓存并注销自身 */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    try {
      var keys = await caches.keys();
      await Promise.all(keys.filter(function (k) { return k.indexOf('cu-') === 0; }).map(function (k) { return caches.delete(k); }));
    } catch (e) {}
    try { await self.registration.unregister(); } catch (e) {}
    try {
      var clients = await self.clients.matchAll({ type: 'window' });
      for (var i = 0; i < clients.length; i++) {
        try { clients[i].navigate(clients[i].url.replace(/\\/app(\\/|$)/, '/')); } catch (e) {}
      }
    } catch (e) {}
  })());
});
"""


def _rel(path: str, root: str) -> str:
    return os.path.relpath(path, root).replace(os.sep, '/')


def _read_json(path: str) -> Dict[str, Any]:
    with open(path, 'r', encoding='utf-8') as f:
        return json.load(f)


def _write_bytes(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


def _json_bytes(data: Any) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def _sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def parse_version(version: str) -> tuple[int, int, int]:
    m = SEMVER_RE.match(str(version or '').strip())
    if not m:
        raise ValueError('无法解析版本号: %r（需要 X.Y.Z）' % (version,))
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


def base_line(version: str) -> str:
    major, minor, _ = parse_version(version)
    return '%d.%d' % (major, minor)


def read_project_version(project_root: str, ns: str) -> str:
    cfg = APP_CONFIG.get(ns)
    if not cfg:
        raise ValueError('未知应用: %s' % ns)
    for rel_path, key in cfg['version_files']:
        path = os.path.join(project_root, rel_path)
        if not os.path.isfile(path):
            continue
        data = _read_json(path)
        value = data.get(key)
        if value:
            return str(value)
    raise FileNotFoundError('找不到 %s 的版本文件' % ns)


def write_project_version(project_root: str, ns: str, version: str) -> List[str]:
    cfg = APP_CONFIG.get(ns)
    if not cfg:
        raise ValueError('未知应用: %s' % ns)
    parse_version(version)
    changed: List[str] = []
    for rel_path, key in cfg['version_files']:
        path = os.path.join(project_root, rel_path)
        if not os.path.isfile(path):
            continue
        data = _read_json(path)
        if data.get(key) == version:
            continue
        data[key] = version
        _write_bytes(path, _json_bytes(data))
        changed.append(rel_path)
    if not changed and not any(
        os.path.isfile(os.path.join(project_root, p)) for p, _ in cfg['version_files']
    ):
        raise FileNotFoundError('找不到 %s 的版本文件' % ns)
    # 确保至少写入第一个存在的版本文件
    primary = None
    for rel_path, key in cfg['version_files']:
        if os.path.isfile(os.path.join(project_root, rel_path)):
            primary = (rel_path, key)
            break
    if primary and primary[0] not in changed:
        # 值本来就相同，无需写入
        pass
    return changed


def bump_version(project_root: str, ns: str, kind: str = 'hot') -> Dict[str, Any]:
    """提升版本号：hot -> patch+1；apk -> minor+1, patch=0。"""
    if kind not in ('hot', 'apk'):
        raise ValueError('kind 必须是 hot 或 apk')
    old = read_project_version(project_root, ns)
    major, minor, patch = parse_version(old)
    if kind == 'hot':
        if patch + 1 >= 1000:
            raise ValueError('热更号 patch 已达到开发版号段（>=1000），禁止继续热更；请改用包更（apk）提升基础线')
        new = '%d.%d.%d' % (major, minor, patch + 1)
    else:
        new = '%d.%d.0' % (major, minor + 1)
    changed = write_project_version(project_root, ns, new)
    return {'app': ns, 'old': old, 'new': new, 'kind': kind, 'changed': changed}


# ── 大资源排除规则（热更清单与 APK 裁剪共用） ─────────────────────────


def _cx_packed_training_paths(output_root: str) -> Set[str]:
    path = os.path.join(output_root, 'resource-packs.json')
    if not os.path.isfile(path):
        return set()
    try:
        data = _read_json(path)
    except Exception:
        return set()
    result: Set[str] = set()
    for pack in data.get('packs') or []:
        for item in pack.get('trainings') or []:
            p = str(item.get('path') or '').strip('/')
            if p:
                result.add(p.split('/')[0])
    return result


def _cx_latest_training_limit(project_root: str) -> int:
    cfg = os.path.join(project_root, 'config.yaml')
    try:
        with open(cfg, 'r', encoding='utf-8') as f:
            text = f.read()
        m = re.search(r'(?m)^\s*max_latest_trainings:\s*(\d+)', text)
        if m:
            return int(m.group(1))
    except OSError:
        pass
    return 7


def _cx_excluded_training_dirs(output_root: str, project_root: str) -> Set[str]:
    excluded = set(_cx_packed_training_paths(output_root))
    try:
        names = [
            n for n in os.listdir(output_root)
            if TRAINING_DIR_RE.match(n) and os.path.isdir(os.path.join(output_root, n))
        ]
    except OSError:
        names = []
    names.sort(reverse=True)
    limit = max(0, _cx_latest_training_limit(project_root))
    excluded.update(names[limit:])
    return excluded


def _build_context(output_root: str, project_root: str, ns: str) -> Dict[str, Any]:
    ctx: Dict[str, Any] = {}
    if ns == 'cx':
        ctx['cx_excluded_trainings'] = _cx_excluded_training_dirs(output_root, project_root)
    return ctx


def is_big_resource(ns: str, rel_path: str, ctx: Dict[str, Any]) -> bool:
    """该路径是否为大资源（不进热更清单、APK 裁剪删除）。"""
    parts = rel_path.split('/')
    top = parts[0]
    if ns == 'sg':
        return top == 'resource-packs'
    if ns == 'bible':
        if top == 'speedtest.bin':
            return True
        if top == 'data':
            if len(parts) >= 2 and parts[1] == 'parsing':
                return True
            # data/bible/<子目录>/... 多译本按需在线下载；仅 data/bible/*.json 主译本进入热更
            if len(parts) >= 4 and parts[1] == 'bible':
                return True
        return False
    if ns == 'cx':
        if top in ('resource-packs', 'data-sql'):
            return True
        if TRAINING_DIR_RE.match(top):
            return top in ctx.get('cx_excluded_trainings', set())
        return False
    if ns == 'books':
        if top in ('speedtest.bin', 'packs'):
            return True
        if top == 'zl-data':
            if len(parts) == 1:
                return True
            if len(parts) == 2 and parts[1] == 'books-index.json':
                return False
            return True
        return False
    return False


def _is_generic_excluded(ns: str, rel_path: str) -> bool:
    if rel_path in GENERIC_EXCLUDE_EXACT:
        return True
    if rel_path.lower().endswith('.apk'):
        return True
    for prefix in GENERIC_EXCLUDE_PREFIXES:
        if rel_path == prefix.rstrip('/') or rel_path.startswith(prefix):
            return True
    # books 站点根 release.json 是书籍数据管理器的数据版本清单，不属于客户端热更
    if ns == 'books' and rel_path == 'release.json':
        return True
    return False


def is_hot_manifest_excluded(ns: str, rel_path: str, ctx: Dict[str, Any]) -> bool:
    return _is_generic_excluded(ns, rel_path) or is_big_resource(ns, rel_path, ctx)


def is_big_resource_dir(ns: str, rel_dir: str, ctx: Dict[str, Any]) -> bool:
    """整个目录是否都属于大资源（可整目录删除）。"""
    rel = rel_dir.rstrip('/') + '/'
    # books 的 zl-data/ 根目录下还保留了 books-index.json，不能整目录删除
    if ns == 'books' and rel == 'zl-data/':
        return False
    return is_big_resource(ns, rel, ctx)


def iter_output_files(output_root: str) -> Iterable[str]:
    for dirpath, dirnames, filenames in os.walk(output_root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            yield _rel(full, output_root)


def collect_hot_files(project_root: str, ns: str, output_root: Optional[str] = None) -> List[Dict[str, Any]]:
    output = output_root or os.path.join(project_root, 'output')
    if not os.path.isdir(output):
        raise FileNotFoundError('output 目录不存在: %s' % output)
    ctx = _build_context(output, project_root, ns)
    files: List[Dict[str, Any]] = []
    for rel_path in iter_output_files(output):
        if is_hot_manifest_excluded(ns, rel_path, ctx):
            continue
        abs_path = os.path.join(output, *rel_path.split('/'))
        files.append({
            'path': rel_path,
            'sha256': _sha256_file(abs_path),
            'size': os.path.getsize(abs_path),
        })
    files.sort(key=lambda item: item['path'])
    return files


_HOT_CONFIG_RE = re.compile(r'(window\.__CX_HOT__\s*=\s*)(\{.*?\})(;)', re.S)


def _patch_hot_config(output_root: str, ns: str, commit: str, dev_meta: Optional[Dict[str, Any]]) -> None:
    """计算清单哈希前，将源码提交和可选的开发版身份写入 main.py 注入的配置。"""
    index_path = os.path.join(output_root, 'index.html')
    if not os.path.isfile(index_path):
        if not dev_meta:
            return
        raise FileNotFoundError('开发版构建缺少 output/index.html: %s' % index_path)
    with open(index_path, 'r', encoding='utf-8', newline='') as f:
        html = f.read()
    matches = _HOT_CONFIG_RE.findall(html)
    if not matches and not dev_meta:
        return  # 普通清单仍支持不含热更配置的静态目录
    if len(matches) != 1:
        raise RuntimeError('未找到唯一的 window.__CX_HOT__ 注入，无法生成热更清单（找到 %d 处）' % len(matches))
    prefix, body, suffix = matches[0]
    try:
        cfg = json.loads(body)
    except Exception as e:
        raise RuntimeError('window.__CX_HOT__ 配置解析失败: %s' % e)
    if not isinstance(cfg, dict):
        raise RuntimeError('window.__CX_HOT__ 配置格式无效')
    if cfg.get('app') != ns:
        raise RuntimeError('window.__CX_HOT__ app 不匹配: %r != %s' % (cfg.get('app'), ns))
    if str(cfg.get('channel') or '') == 'dev':
        raise RuntimeError('output/index.html 已经是开发版配置，不能重复生成清单')
    # 旧版 --dev 可传 7 位，保留 devCommit，但不猜测第 8 位。
    cfg['commit'] = commit if len(commit) == 8 else ''
    if dev_meta:
        cfg['version'] = dev_meta['version']
        cfg['baseLine'] = dev_meta['baseLine']
        cfg['channel'] = 'dev'
        cfg['devBuildId'] = dev_meta['buildId']
        cfg['devCommit'] = commit
        cfg['devBuiltAt'] = dev_meta['builtAt']
    new_body = json.dumps(cfg, ensure_ascii=False, separators=(',', ':'))
    if new_body == body:
        return
    html = html.replace(prefix + body + suffix, prefix + new_body + suffix, 1)
    with open(index_path, 'w', encoding='utf-8', newline='') as f:
        f.write(html)


def build_hot_release(
    project_root: str,
    ns: str,
    output_root: Optional[str] = None,
    version: Optional[str] = None,
    dev: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    output = output_root or os.path.join(project_root, 'output')
    current = version or read_project_version(project_root, ns)
    dev_meta: Optional[Dict[str, Any]] = None
    if dev:
        if not isinstance(dev, dict):
            raise ValueError('dev 参数必须是字典')
        if version:
            raise ValueError('开发版清单不能同时指定 version 覆盖（开发版版本由 base 版本 + run + commit 计算）')
        if dev.get('run_number') is None or not dev.get('commit'):
            raise ValueError('开发版清单需要 run_number 与 commit')
        built_at = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        dev_name = make_dev_version(current, dev.get('run_number'), dev.get('commit'))
        commit = str(dev['commit']).strip().lower()[:8]
        dev_meta = {
            'version': dev_name,
            'baseLine': dev_base_line(dev_name),
            'buildId': int(str(dev.get('run_number')).strip()),
            'commit': commit,
            'builtAt': built_at,
        }
        current = dev_name
    else:
        # 正式热更和所有 APK 共享此入口；无可靠来源时清空旧值，不从版本号推断。
        sha = os.environ.get('GITHUB_SHA', '').strip().lower()
        commit = sha[:8] if re.fullmatch(r'[0-9a-f]{8,40}', sha) else ''
    line = base_line(current)
    _patch_hot_config(output, ns, commit, dev_meta)
    files = collect_hot_files(project_root, ns, output)
    manifest = {
        'schema': SCHEMA_MANIFEST,
        'app': ns,
        'version': current,
        'files': files,
        'totalSize': sum(item['size'] for item in files),
    }
    manifest_bytes = _json_bytes(manifest)
    manifest_rel = 'hot/manifest.json'
    manifest_path = os.path.join(output, 'hot', 'manifest.json')
    _write_bytes(manifest_path, manifest_bytes)
    release = {
        'schema': SCHEMA_RELEASE,
        'app': ns,
        'version': current,
        'baseLine': line,
        'commit': commit,
        'builtAt': dev_meta['builtAt'] if dev_meta else time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'manifest': {
            'file': manifest_rel,
            'sha256': hashlib.sha256(manifest_bytes).hexdigest(),
            'size': len(manifest_bytes),
        },
    }
    if dev_meta:
        release['channel'] = 'dev'
        release['buildId'] = dev_meta['buildId']
    release_path = os.path.join(output, 'hot', 'release.json')
    _write_bytes(release_path, _json_bytes(release))
    compat = write_legacy_app_compat(output)
    return {
        'app': ns,
        'version': current,
        'baseLine': line,
        'channel': 'dev' if dev_meta else 'stable',
        'dev': dev_meta,
        'manifestPath': manifest_path,
        'releasePath': release_path,
        'fileCount': len(files),
        'totalSize': manifest['totalSize'],
        'release': release,
        'legacyCompat': compat,
    }


def _safe_manifest_rel(rel: Any) -> str:
    p = str(rel or '').replace('\\', '/')
    if not p or p.startswith('/') or ':' in p:
        raise ValueError('清单路径无效: %r' % (rel,))
    for seg in p.split('/'):
        if seg in ('', '.', '..'):
            raise ValueError('清单路径无效: %r' % (rel,))
    return p


def stage_dev_publish(
    project_root: str,
    ns: str,
    output_root: Optional[str] = None,
    dest_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """把开发版热更文件整理到独立发布目录（只含清单文件 + hot/manifest.json + hot/release.json）。

    dev-web 工作流只需把该目录发布到 dev-site 分支，分支保持最小且与清单严格一致。
    """
    if not dest_dir:
        raise ValueError('缺少发布目录')
    output = output_root or os.path.join(project_root, 'output')
    manifest_path = os.path.join(output, 'hot', 'manifest.json')
    release_path = os.path.join(output, 'hot', 'release.json')
    manifest = _read_json(manifest_path)
    release = _read_json(release_path)
    if release.get('channel') != 'dev':
        raise ValueError('只有开发版清单（channel=dev）才能发布到 dev-site')
    if manifest.get('version') != release.get('version') or manifest.get('app') != ns:
        raise ValueError('清单与 release.json 不一致')
    dest_abs = os.path.abspath(dest_dir)
    out_abs = os.path.abspath(output)
    if dest_abs == out_abs or dest_abs.startswith(out_abs + os.sep) or out_abs.startswith(dest_abs + os.sep):
        raise ValueError('发布目录不能与 output 目录重叠: %s' % dest_dir)
    if os.path.isdir(dest_abs):
        shutil.rmtree(dest_abs)
    os.makedirs(dest_abs, exist_ok=True)
    copied = 0
    total = 0
    for item in manifest.get('files') or []:
        rel = _safe_manifest_rel(item.get('path'))
        src = os.path.join(output, *rel.split('/'))
        if not os.path.isfile(src):
            raise FileNotFoundError('清单文件缺失: %s' % rel)
        dst = os.path.join(dest_abs, *rel.split('/'))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)
        copied += 1
        total += os.path.getsize(dst)
    for hot_name in ('manifest.json', 'release.json'):
        src = os.path.join(output, 'hot', hot_name)
        dst = os.path.join(dest_abs, 'hot', hot_name)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)
    return {'dest': dest_abs, 'version': release.get('version'), 'fileCount': copied, 'totalSize': total}


def cleanup_legacy_output(project_root: str, output_root: Optional[str] = None) -> List[str]:
    """删除旧热更方案在 output/ 中遗留的 app/content/shell 目录与文件。"""
    output = output_root or os.path.join(project_root, 'output')
    removed: List[str] = []
    for name in LEGACY_HOT_DIRS:
        path = os.path.join(output, name)
        if os.path.isdir(path):
            shutil.rmtree(path)
            removed.append(name + '/')
    for name in LEGACY_HOT_FILES:
        path = os.path.join(output, name)
        if os.path.isfile(path):
            os.remove(path)
            removed.append(name)
    return removed


def write_legacy_app_compat(output_root: str) -> List[str]:
    """写入旧 /app/ scope PWA 的兼容跳转页与自毁 SW（Web 部署用，APK 裁剪会删除）。"""
    app_dir = os.path.join(output_root, 'app')
    os.makedirs(app_dir, exist_ok=True)
    written = []
    index_path = os.path.join(app_dir, 'index.html')
    _write_bytes(index_path, LEGACY_APP_INDEX_HTML.encode('utf-8'))
    written.append('app/index.html')
    sw_path = os.path.join(app_dir, 'sw.js')
    _write_bytes(sw_path, LEGACY_APP_SW_JS.encode('utf-8'))
    written.append('app/sw.js')
    return written


def prune_output_for_apk(project_root: str, ns: str, output_root: Optional[str] = None) -> List[str]:
    """按热更大资源排除规则裁剪 output/（APK cap sync 前使用）。

    保留热更清单文件与 hot/release.json、hot/manifest.json、version.json 等运行所需文件。
    """
    output = output_root or os.path.join(project_root, 'output')
    ctx = _build_context(output, project_root, ns)
    removed: List[str] = []
    # 先删空/非空大资源目录（按前缀匹配整个目录删除，避免逐个文件）
    top_dirs: Set[str] = set()
    for dirpath, dirnames, filenames in os.walk(output):
        for name in list(dirnames):
            full = os.path.join(dirpath, name)
            rel = _rel(full, output)
            if is_big_resource_dir(ns, rel, ctx):
                shutil.rmtree(full)
                removed.append(rel + '/')
                dirnames.remove(name)
    for rel_path in list(iter_output_files(output)):
        if is_big_resource(ns, rel_path, ctx) or rel_path.lower().endswith('.apk'):
            abs_path = os.path.join(output, *rel_path.split('/'))
            if os.path.isfile(abs_path):
                os.remove(abs_path)
                removed.append(rel_path)
    removed.extend(cleanup_legacy_output(project_root, output))
    return removed


def verify_hot_manifest(project_root: str, ns: str, output_root: Optional[str] = None) -> Dict[str, Any]:
    """校验 output/hot/manifest.json 是否与当前 output/ 文件完全一致。"""
    output = output_root or os.path.join(project_root, 'output')
    manifest_path = os.path.join(output, 'hot', 'manifest.json')
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError('热更清单不存在: %s' % manifest_path)
    manifest = _read_json(manifest_path)
    if manifest.get('schema') != SCHEMA_MANIFEST:
        raise ValueError('热更清单 schema 不支持: %r' % manifest.get('schema'))
    if manifest.get('app') != ns:
        raise ValueError('热更清单 app 不匹配: %r != %s' % (manifest.get('app'), ns))
    version = read_project_version(project_root, ns)
    if manifest.get('version') != version:
        raise ValueError('热更清单版本过旧: %s != %s' % (manifest.get('version'), version))
    expected = {item['path']: item for item in collect_hot_files(project_root, ns, output)}
    listed = manifest.get('files')
    if not isinstance(listed, list):
        raise ValueError('热更清单 files 无效')
    actual = {}
    for item in listed:
        if not isinstance(item, dict) or not isinstance(item.get('path'), str):
            raise ValueError('热更清单文件项无效')
        actual[item['path']] = item
    missing = sorted(set(expected) - set(actual))
    extra = sorted(set(actual) - set(expected))
    changed = sorted(
        p for p in set(expected) & set(actual)
        if expected[p]['sha256'] != actual[p].get('sha256') or expected[p]['size'] != actual[p].get('size')
    )
    if missing or extra or changed:
        details = []
        if missing:
            details.append('清单缺少 %d 个文件: %s' % (len(missing), ', '.join(missing[:5])))
        if extra:
            details.append('清单多出 %d 个文件: %s' % (len(extra), ', '.join(extra[:5])))
        if changed:
            details.append('%d 个文件内容不一致: %s' % (len(changed), ', '.join(changed[:5])))
        raise ValueError('热更清单与 output 不一致: ' + '；'.join(details))
    return {
        'app': ns,
        'version': version,
        'fileCount': len(expected),
        'totalSize': sum(item['size'] for item in expected.values()),
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description='构建热更发布清单')
    parser.add_argument('--app', default=None, help='应用名（sg/bible/cx/books），默认取工程目录名')
    parser.add_argument('--prune-apk', action='store_true', help='裁剪 output/ 中不进 APK 的大资源')
    parser.add_argument('--verify', action='store_true', help='校验 output/hot/manifest.json 与当前 output 文件一致')
    parser.add_argument('--output', default=None, help='output 目录（默认 <project>/output）')
    parser.add_argument('--project', default=None, help='工程根目录（默认脚本上级目录）')
    parser.add_argument('--dev', action='store_true', help='生成开发版热更清单（channel=dev）')
    parser.add_argument('--run-number', default=None, help='GitHub Actions run_number（--dev 必填）')
    parser.add_argument('--commit', default=None, help='短 commit（--dev 必填，7-40 位十六进制）')
    parser.add_argument('--stage-dir', default=None, help='配合 --dev：把开发版发布文件整理到该目录')
    args = parser.parse_args(argv)

    project = os.path.abspath(args.project or os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    ns = args.app or os.path.basename(project)
    if ns not in APP_CONFIG:
        print('未知应用目录: %s（可用 --app 指定）' % ns, file=sys.stderr)
        return 2
    output = os.path.abspath(args.output) if args.output else os.path.join(project, 'output')
    if args.dev:
        if args.verify or args.prune_apk:
            print('--dev 不能与 --verify / --prune-apk 同时使用', file=sys.stderr)
            return 2
        if args.run_number is None or not args.commit:
            print('--dev 需要同时提供 --run-number 与 --commit', file=sys.stderr)
            return 2
        cleanup_legacy_output(project, output)
        try:
            result = build_hot_release(project, ns, output, dev={'run_number': args.run_number, 'commit': args.commit})
            staged = stage_dev_publish(project, ns, output, args.stage_dir) if args.stage_dir else None
        except Exception as e:
            print('开发版热更清单生成失败: %s' % e, file=sys.stderr)
            return 1
        print('开发版热更清单生成完成: %s %s (%s) files=%d total=%.2fMB' % (
            ns, result['version'], result.get('channel'), result['fileCount'], result['totalSize'] / (1024 * 1024),
        ))
        if staged:
            print('开发版发布目录已就绪: %s files=%d total=%.2fMB' % (
                staged['dest'], staged['fileCount'], staged['totalSize'] / (1024 * 1024),
            ))
        return 0
    if args.prune_apk:
        removed = prune_output_for_apk(project, ns, output)
        print('APK 裁剪完成: %s（删除 %d 项）' % (ns, len(removed)))
        return 0
    if args.verify:
        try:
            result = verify_hot_manifest(project, ns, output)
        except Exception as e:
            print('热更清单校验失败: %s' % e, file=sys.stderr)
            return 1
        print('热更清单校验通过: %s %s files=%d total=%.2fMB' % (
            ns, result['version'], result['fileCount'], result['totalSize'] / (1024 * 1024),
        ))
        return 0
    cleanup_legacy_output(project, output)
    result = build_hot_release(project, ns, output)
    print('热更清单生成完成: %s %s files=%d total=%.2fMB manifest=%s' % (
        ns, result['version'], result['fileCount'],
        result['totalSize'] / (1024 * 1024), os.path.basename(result['manifestPath']),
    ))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
