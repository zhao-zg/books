#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""交互式发布脚本（四端共用）。

流程：选择发布方式（热更 / 包更 / 不改版本号）-> 递增版本 -> 判定发布类型
      -> 写入 changelog -> 确认 -> 提交推送分支 -> 创建并推送 tag。
由 release.bat 调用（bat 仅作纯 ASCII 启动器，避免 cmd 解析中文批处理的编码问题）。
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
PROJECT = SCRIPTS_DIR.parent
NS = PROJECT.name
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from build_hot_release import APP_CONFIG, bump_version, read_project_version  # noqa: E402
from release_kind import classify  # noqa: E402

TITLES = {
    'books': '发布新版本 - 书报',
}
ACTIONS_URLS = {
    'books': 'https://github.com/zhao-zg/books/actions',
    'sg': 'https://github.com/zhao-zg/sg/actions',
    'cx': 'https://github.com/zhao-zg/cx/actions',
    'bible': 'https://github.com/zhao-zg/bible/actions',
}
VERSION_RE = re.compile(r'^\d+\.\d+\.\d+$')


def out(*args) -> None:
    print(*args, flush=True)


def ask(prompt: str, default: str = '') -> str:
    try:
        return input(prompt).strip()
    except (EOFError, KeyboardInterrupt):
        out()
        return default


def git_quiet(*args: str) -> int:
    proc = subprocess.run(
        ['git', *args], cwd=str(PROJECT),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    return proc.returncode


def git(*args: str) -> int:
    return subprocess.run(['git', *args], cwd=str(PROJECT)).returncode


def is_dirty(paths) -> bool:
    for extra in (['diff', '--quiet', '--', *paths], ['diff', '--cached', '--quiet', '--', *paths]):
        if git_quiet(*extra) != 0:
            return True
    return False


def version_files():
    cfg = APP_CONFIG.get(NS) or {}
    return [rel for rel, _key in cfg.get('version_files', []) if (PROJECT / rel).is_file()]


def run_changelog(version: str) -> int:
    script = PROJECT / 'update_changelog.py'
    if not script.is_file():
        out('✗ 找不到 %s' % script.name)
        return 1
    return subprocess.run(
        [sys.executable, str(script), '--version', version], cwd=str(PROJECT)
    ).returncode


def main() -> int:
    if NS not in APP_CONFIG:
        out('✗ 未知应用目录: %s（可用 --app 指定）' % NS)
        return 2

    out('=' * 60)
    out(' ' + TITLES.get(NS, '发布新版本'))
    out('=' * 60)
    out()

    try:
        current = read_project_version(str(PROJECT), NS)
    except Exception as exc:  # noqa: BLE001
        out('✗ 读取当前版本号失败: %s' % exc)
        return 1
    out('当前版本: v%s' % current)
    out()

    files = version_files()
    dirty_before = is_dirty(files) if files else False

    out('请选择发布方式:')
    out('  1. 热更   (第三位 +1：同基础线热更，同时构建同名 APK 供旧基础线用户包更)')
    out('  2. 包更   (提升基础包版本，第二位 +1、第三位归 0，发布 APK)')
    out('  3. 不改版本号，直接发布当前版本 v%s' % current)
    if dirty_before:
        out('⚠ 检测到版本文件有未提交修改（可能已运行过 bump_version.py），若已递增请选 3')
    choice = ask('请输入 1/2/3 (直接回车=3 不改版本号): ', default='3').replace(' ', '') or '3'
    if choice not in ('1', '2', '3'):
        out('✗ 无效选择: %s' % choice)
        return 1
    if choice in ('1', '2'):
        kind_arg = 'hot' if choice == '1' else 'apk'
        try:
            result = bump_version(str(PROJECT), NS, kind_arg)
        except Exception as exc:  # noqa: BLE001
            out('✗ 版本号更新失败: %s' % exc)
            return 1
        out('%s: %s -> %s (%s)，已更新: %s' % (
            NS, result['old'], result['new'], kind_arg,
            ', '.join(result['changed']) or '无（值已相同）',
        ))
    out()

    # 重新读取版本号并校验（bump 后以最新值为准）
    try:
        version = read_project_version(str(PROJECT), NS)
    except Exception as exc:  # noqa: BLE001
        out('✗ 重新读取版本号失败: %s' % exc)
        return 1
    if not VERSION_RE.match(version):
        out('✗ 当前版本号 %s 不是 X.Y.Z 格式' % version)
        return 1
    out('将发布版本: v%s' % version)
    out()

    # 根据版本号与最近 git tag 判定发布类型（hot / apk）
    try:
        kind, latest = classify(str(PROJECT), version)
    except (ValueError, RuntimeError) as exc:
        out('✗ %s' % exc)
        out('✗ 无法判定发布类型，请检查版本号与 git tag 标签')
        return 1
    tag = 'v%s' % version
    if kind == 'hot':
        out('发布类型: 热更（同基础线走热更；同时创建并推送 tag %s，由 CI 构建同名 APK 供跨基础线/新装用户）' % tag)
    else:
        out('发布类型: 包更（将创建并推送 tag %s，由 CI 构建 APK）' % tag)
    if latest:
        out('最近 APK 标签: v%s' % latest)
    out()

    # 提交前最终检查版本文件是否已改（选 1/2 后 bump_version 会改动版本文件）
    version_dirty = is_dirty(files) if files else False

    # 检查该版本 tag 是否已存在（重发场景）
    write_changelog = True
    if git_quiet('rev-parse', '--verify', tag) == 0:
        out('检测到 %s 已发布过（重发模式）' % tag)
        ans = ask('是否更新此版本的更新内容？(y/n，直接回车跳过): ', default='')
        if ans.lower() != 'y':
            write_changelog = False
    if write_changelog:
        out()
        if run_changelog(version) != 0:
            out('⚠ changelog 写入失败，但继续发布流程')
        out()

    # 最后确认：推送 tag/部署不可撤销
    if kind == 'hot':
        prompt = '确认发布热更 v%s 吗？将推送分支并创建 tag %s（同基础线走热更 + 构建同名 APK） (y/n): ' % (version, tag)
    else:
        prompt = '确认发布包更 v%s 吗？将创建并推送 tag %s，由 CI 构建 APK (y/n): ' % (version, tag)
    if ask(prompt, default='').lower() != 'y':
        out('已取消')
        return 0

    out()
    out('=== 提交版本文件与更新内容 ===')
    changelog_dirty = False
    if write_changelog and (PROJECT / 'changelog.json').is_file():
        changelog_dirty = is_dirty(['changelog.json'])

    if version_dirty:
        out('提交版本更新...')
        if git('add', *files) != 0 or (changelog_dirty and git('add', 'changelog.json') != 0) \
                or git('commit', '-m', '更新版本号到 v%s' % version) != 0:
            out('✗ 提交版本更新失败')
            return 1
        out('✓ 版本更新已提交')
        out()
    elif changelog_dirty:
        out('提交更新内容...')
        if git('add', 'changelog.json') != 0 or git('commit', '-m', '更新 v%s 更新内容' % version) != 0:
            out('✗ 提交更新内容失败')
            return 1
        out('✓ changelog 已提交')
        out()

    out('=== 推送分支 ===')
    if git('push') != 0:
        out('✗ 推送分支失败')
        return 1
    out('✓ 分支已推送')

    out()
    out('=== 创建并推送 APK tag ===')
    if git_quiet('rev-parse', '--verify', tag) == 0:
        out('Tag %s 已存在，正在删除并重新发布...' % tag)
        git('tag', '-d', tag)
        git_quiet('push', 'origin', ':refs/tags/%s' % tag)
        out('✓ 已删除旧 Tag %s' % tag)

    if git('tag', '-a', tag, '-m', 'Release %s' % tag) != 0:
        out('✗ 创建 tag 失败')
        return 1
    out('✓ Tag %s 已创建' % tag)

    if git('push', 'origin', tag) != 0:
        out('✗ 推送 tag 失败')
        return 1
    out('✓ Tag %s 已推送到 GitHub' % tag)

    out()
    out('=' * 60)
    out('✓ 发布完成（%s）！' % tag)
    out('=' * 60)
    out()
    out('GitHub Actions 将自动：')
    out('  1. 构建离线版 APK（%s，内置最新 Web）' % tag)
    out('  2. 创建 GitHub Release')
    out('  3. 上传 APK 到 Release 并重新部署站点更新 version.json')
    out()
    out('查看构建进度：')
    out(ACTIONS_URLS.get(NS, 'https://github.com/zhao-zg/%s/actions' % NS))
    out()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())