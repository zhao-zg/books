#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""共享最小启动壳构建脚本（四端逐字节同哈希副本）。

按 docs/hot-update-design.md §6 的顺序完成：
  1. 生成应用壳清单与全量 ZIP（shell/）
  2. 生成内容清单与内容种子（content/）
  3. 从 src/boot/ 复制最小启动壳到 --out（默认 output-boot）
  4. 写入 boot-meta.json（baseVersion/capabilities/seedShellVersion/seedDataVersion 与种子哈希）
  5. 把应用壳全量 ZIP 与内容种子分别写入 seed-shell.zip / seed-content.zip
  6. 校验启动壳文件白名单与体积预算（种子包不计）

启动壳目录即 capacitor.config.json 的 webDir，也是 PWA 引导根。
"""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import shutil
import sys

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from scripts.content_manifest import build_content  # noqa: E402
from scripts.shell_manifest import build_shell  # noqa: E402

# 启动壳白名单：仅这些文件允许进入启动壳，种子包另列
BOOT_WHITELIST = {
    'index.html', 'boot.js', 'boot.css', 'shell-updater.js',
    'sw.js', 'boot-meta.json', 'boot-guard.js', 'offline.html',
}
SEED_WHITELIST = {'seed-shell.zip', 'seed-content.zip'}
MAX_BOOT_BYTES = 100 * 1024
MAX_BOOT_GZIP_BYTES = 40 * 1024
BOOT_OK_MARKER = 'CX_BOOT_OK'
HOT_UPDATE_MARKER = 'CX_HOT_UPDATE_INJECT'
BOOT_OK_SCRIPT = (
    '<script>/* CX_BOOT_OK */try{localStorage.removeItem(\'cu_shell_pending\');'
    'localStorage.removeItem(\'cu_shell_pending_count\');}catch(e){}</script>'
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _dump_json_bytes(data) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def _read_json(path: str, default=None):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _base_version(project_root: str) -> str:
    app_cfg = _read_json(os.path.join(project_root, 'app_config.json')) or {}
    pkg = _read_json(os.path.join(project_root, 'package.json')) or {}
    return str(app_cfg.get('version') or pkg.get('version') or '1.0.0')


def _read_servers_js(project_root: str) -> str:
    """从 config.yaml 读取远程服务器列表，注入启动壳的 baseUrls（不硬编码）。"""
    cfg_path = os.path.join(project_root, 'config.yaml')
    urls: list[str] = []
    try:
        import yaml
        with open(cfg_path, 'r', encoding='utf-8') as f:
            cfg = yaml.safe_load(f) or {}
        servers = cfg.get('servers') or {}
        remote = cfg.get('remote_servers') or {}
        for key in ('cloudflare', 'appPages', 'site'):
            val = servers.get(key)
            if isinstance(val, list):
                urls.extend(str(x) for x in val if x)
            elif isinstance(val, str) and val:
                urls.append(val)
        val = remote.get('cloudflare')
        if isinstance(val, list):
            urls.extend(str(x) for x in val if x)
    except Exception:
        pass
    deduped = []
    for u in urls:
        u = u.strip().rstrip('/')
        if u and u not in deduped:
            deduped.append(u)
    return json.dumps(deduped, ensure_ascii=False)


def validate_boot_dir(boot_dir: str, enforce_budget: bool = True) -> None:
    """白名单 + 体积预算断言（种子包单列白名单，不计入体积）。"""
    names = sorted(os.listdir(boot_dir))
    unknown = [n for n in names if n not in BOOT_WHITELIST and n not in SEED_WHITELIST]
    if unknown:
        raise SystemExit(f'✗ 启动壳包含白名单外文件: {", ".join(unknown)}')
    required = {'index.html', 'boot.js', 'boot.css', 'shell-updater.js', 'boot-meta.json',
                'seed-shell.zip', 'seed-content.zip'}
    missing = sorted(n for n in required if n not in names)
    if missing:
        raise SystemExit(f'✗ 启动壳缺少必需文件: {", ".join(missing)}')
    total = 0
    gz_total = 0
    for name in names:
        if name in SEED_WHITELIST:
            continue
        path = os.path.join(boot_dir, name)
        if not os.path.isfile(path):
            raise SystemExit(f'✗ 启动壳不允许子目录/非文件: {name}')
        with open(path, 'rb') as f:
            data = f.read()
        total += len(data)
        gz_total += len(gzip.compress(data, compresslevel=9))
    if enforce_budget:
        if total > MAX_BOOT_BYTES:
            raise SystemExit(f'✗ 启动壳体积超预算: {total} > {MAX_BOOT_BYTES} bytes')
        if gz_total > MAX_BOOT_GZIP_BYTES:
            raise SystemExit(f'✗ 启动壳 gzip 体积超预算: {gz_total} > {MAX_BOOT_GZIP_BYTES} bytes')
    print(f'✓ 启动壳校验通过: {len(names) - len(SEED_WHITELIST)} 文件 '
          f'{total} bytes (gzip {gz_total})，种子包 {len(SEED_WHITELIST)} 个')


def _hot_update_script(ns: str, base_urls) -> str:
    """生成热更配置与共享客户端脚本标签（注入到 <head> 开头）。"""
    cfg = {
        'namespace': ns,
        'baseUrls': list(base_urls or []),
        'contentReleasePath': 'content/release.json',
        'shellReleasePath': 'shell/release.json',
    }
    cfg_js = json.dumps(cfg, ensure_ascii=False).replace('</', '<\\/')
    return (
        f'<script>/* {HOT_UPDATE_MARKER} */window.__CX_HOT_UPDATE__={cfg_js};</script>\n'
        '<script src="./js/shared/content-update.js"></script>\n'
        '<script src="./js/shared/shell-update.js"></script>\n'
        '<script src="./js/shared/hot-update-client.js"></script>\n'
    )


def inject_boot_ok(root: str, ns: str = '', base_urls=None) -> None:
    """向应用壳入口注入启动守卫成功标记与热更客户端。

    热更配置与脚本注入到 <head> 开头，使 fetch 拦截在业务数据请求前生效；
    启动守卫标记注入到 </body> 前。幂等：已有对应标记则跳过。在生成应用壳
    清单前调用，这样注入后的 index.html 也会计入 shellVersion 与种子包。
    """
    index_path = os.path.join(root, 'index.html')
    if not os.path.isfile(index_path):
        return
    with open(index_path, 'r', encoding='utf-8') as f:
        html = f.read()
    changed = False
    if ns and HOT_UPDATE_MARKER not in html:
        head = re.search(r'<head\b[^>]*>', html, flags=re.IGNORECASE)
        block = _hot_update_script(ns, base_urls)
        if head:
            html = html[:head.end()] + '\n' + block + html[head.end():]
        else:
            html = block + '\n' + html
        changed = True
    if BOOT_OK_MARKER not in html:
        idx = html.lower().rfind('</body>')
        if idx < 0:
            html = html + '\n' + BOOT_OK_SCRIPT + '\n'
        else:
            html = html[:idx] + BOOT_OK_SCRIPT + '\n' + html[idx:]
        changed = True
    if not changed:
        return
    with open(index_path, 'w', encoding='utf-8') as f:
        f.write(html)


def _copy_boot_web(out_dir: str, web_out: str) -> None:
    """把启动壳运行时文件复制到站点子目录（PWA 引导根，不含种子包）。"""
    web_out = os.path.abspath(web_out)
    if os.path.isdir(web_out):
        shutil.rmtree(web_out)
    os.makedirs(web_out, exist_ok=True)
    for name in sorted(os.listdir(out_dir)):
        if name in SEED_WHITELIST:
            continue
        src_path = os.path.join(out_dir, name)
        if os.path.isfile(src_path):
            shutil.copy2(src_path, os.path.join(web_out, name))


def build_boot_shell(project_root: str, ns: str, out_dir: str, root: str = None,
                     platforms: list[str] | None = None, min_base_version: str | None = None,
                     content_schema: list[int] | None = None,
                     required_capabilities: list[str] | None = None,
                     enforce_budget: bool = True, web_out: str | None = None) -> dict:
    project_root = os.path.abspath(project_root)
    root = os.path.abspath(root or os.path.join(project_root, 'output'))
    out_dir = os.path.abspath(out_dir or os.path.join(project_root, 'output-boot'))
    platforms = platforms or ['android', 'web']
    content_schema = content_schema or [1, 2]
    required_capabilities = required_capabilities or []
    base_version = min_base_version or _base_version(project_root)
    servers_js = _read_servers_js(project_root)
    remote_base_urls = json.loads(servers_js)

    # 0) 应用壳入口注入启动守卫成功标记与热更客户端（幂等）
    inject_boot_ok(root, ns=ns, base_urls=remote_base_urls)

    # 1) 应用壳清单与全量包（排除内容与基础层文件）
    shell_release = build_shell(
        root, os.path.join(root, 'shell'), ns,
        platforms=platforms, min_base_version=base_version,
        content_schema=content_schema, required_capabilities=required_capabilities,
        write_meta=False,
    )
    # 2) 内容清单与内容种子
    content_manifest = build_content(root, os.path.join(root, 'content'), ns)

    # 3) 复制启动壳源码
    boot_src = os.path.join(project_root, 'src', 'boot')
    if not os.path.isdir(boot_src):
        raise SystemExit(f'✗ 未找到启动壳源码目录: {boot_src}')
    if os.path.isdir(out_dir):
        shutil.rmtree(out_dir)
    os.makedirs(out_dir, exist_ok=True)
    for name in sorted(os.listdir(boot_src)):
        src_path = os.path.join(boot_src, name)
        if not os.path.isfile(src_path):
            continue
        if name not in BOOT_WHITELIST:
            raise SystemExit(f'✗ src/boot/ 包含白名单外文件: {name}')
        shutil.copy2(src_path, os.path.join(out_dir, name))

    # 4) 写入 boot-meta.json
    shell_pack_path = os.path.join(root, shell_release['pack']['file'])
    content_seed_path = os.path.join(root, 'content', 'seed-content.zip')
    if not os.path.isfile(content_seed_path):
        raise SystemExit(f'✗ 内容种子未生成: {content_seed_path}')
    with open(shell_pack_path, 'rb') as f:
        shell_pack_bytes = f.read()
    with open(content_seed_path, 'rb') as f:
        content_seed_bytes = f.read()
    shell_version = shell_release['shellVersion']
    data_version = content_manifest['dataVersion']

    meta = {
        'schema': 1,
        'namespace': ns,
        'baseVersion': base_version,
        'capabilities': ['boot-webview-m0', 'boot-web-zip', 'content-cache-v1'],
        'platforms': platforms,
        'minBaseVersion': base_version,
        'contentSchema': content_schema,
        'seedShellVersion': shell_version,
        'seedDataVersion': data_version,
        'seedShell': {
            'file': 'seed-shell.zip',
            'sha256': _sha256_bytes(shell_pack_bytes),
            'size': len(shell_pack_bytes),
        },
        'seedContent': {
            'file': 'seed-content.zip',
            'sha256': _sha256_bytes(content_seed_bytes),
            'size': len(content_seed_bytes),
        },
        'remoteBaseUrls': remote_base_urls,
        'builtAt': shell_release['builtAt'],
    }
    with open(os.path.join(out_dir, 'boot-meta.json'), 'wb') as f:
        f.write(_dump_json_bytes(meta))

    # 5) 写入两个种子包（与发布应用壳全量包 / 内容种子逐字节一致）
    shutil.copy2(shell_pack_path, os.path.join(out_dir, 'seed-shell.zip'))
    shutil.copy2(content_seed_path, os.path.join(out_dir, 'seed-content.zip'))
    # 内容种子只随启动壳（APK 首装）分发；从 Web 部署目录移除，避免超过
    # Pages 单文件体积限制（bible/cx/books 种子 >25MB）
    if os.path.abspath(out_dir) != os.path.dirname(os.path.abspath(content_seed_path)):
        try:
            os.remove(content_seed_path)
        except OSError:
            pass

    # 6) 白名单与体积断言
    validate_boot_dir(out_dir, enforce_budget=enforce_budget)

    # 7) PWA 引导根（站点子目录，如 output/app/）不含种子
    if web_out:
        _copy_boot_web(out_dir, web_out)

    return {
        'bootDir': out_dir,
        'webBootDir': os.path.abspath(web_out) if web_out else '',
        'baseVersion': base_version,
        'shellVersion': shell_version,
        'dataVersion': data_version,
        'seedShellSha256': meta['seedShell']['sha256'],
        'seedContentSha256': meta['seedContent']['sha256'],
        'bootMeta': meta,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description='构建最小启动壳 output-boot/ 与种子包')
    parser.add_argument('--ns', required=True, choices=['sg', 'bible', 'cx', 'books'])
    parser.add_argument('--out', default='output-boot')
    parser.add_argument('--root', default='output')
    parser.add_argument('--platforms', default='android,web')
    parser.add_argument('--min-base-version', default=None)
    parser.add_argument('--content-schema', default='1,2')
    parser.add_argument('--required-capabilities', default='')
    parser.add_argument('--no-budget-check', action='store_true')
    parser.add_argument('--web-out', default='auto',
                        help='PWA 引导根输出目录（默认 <root>/app；传 off 关闭）')
    args = parser.parse_args()
    project_root = os.path.dirname(os.path.abspath(__file__))
    project_root = os.path.dirname(project_root)
    platforms = [p.strip() for p in args.platforms.split(',') if p.strip()]
    content_schema = [int(x) for x in args.content_schema.split(',') if x.strip()]
    caps = [c.strip() for c in args.required_capabilities.split(',') if c.strip()]
    web_out = None
    if args.web_out not in ('off', 'none', ''):
        web_out = (os.path.join(os.path.abspath(args.root), 'app')
                   if args.web_out == 'auto' else args.web_out)
    result = build_boot_shell(
        project_root, args.ns, args.out, root=args.root,
        platforms=platforms, min_base_version=args.min_base_version,
        content_schema=content_schema, required_capabilities=caps,
        enforce_budget=not args.no_budget_check,
        web_out=web_out,
    )
    print(f'✓ 启动壳已生成: base={result["baseVersion"]} shell={result["shellVersion"]} '
          f'data={result["dataVersion"]}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
