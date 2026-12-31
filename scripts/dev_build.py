#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""开发版构建触发脚本（四端共用）。

本地双击 dev-build.bat 或直接运行本脚本：通过 GitHub CLI（gh）触发仓库的
`dev-build.yml` 工作流（workflow_dispatch），由 GitHub Actions 构建并发布开发版：
  - mode=both : 热更开发版（发布到 dev-site 分支）+ 安装包开发版（<App>-dev.apk 发到 dev 预发布）
  - mode=apk  : 仅安装包开发版
  - mode=web  : 仅热更开发版

开发版版本号由 CI 计算；等待和下载仅跟踪本次 gh 返回的运行链接。

用法:
  python scripts/dev_build.py                              # 交互选择构建类型
  python scripts/dev_build.py --mode both                  # 直接指定 both|web|apk
  python scripts/dev_build.py --mode both --wait           # 触发后等待构建结束
  python scripts/dev_build.py --mode apk --wait --download # 等待结束并下载 APK 到项目根目录
  python scripts/dev_build.py --dry-run                    # 只打印将要执行的命令

可选参数:
  --ref <branch>   在哪个远端分支上触发（默认当前分支）
  --wait           等待 Actions 运行结束
  --download       成功后下载开发版 APK 与 dev-apk.json 到项目根目录（隐含 --wait）
  --yes, -y        跳过确认（工作区未提交/未推送提醒也一并跳过）
  --dry-run        只打印将要执行的 gh 命令，不实际触发

前置条件:
  - 已安装 GitHub CLI（gh）：https://cli.github.com/（等待需要支持返回运行链接，下载需要清单含 runId）
  - 已执行 `gh auth login`，或设置环境变量 GH_TOKEN / GITHUB_TOKEN
  - 目标分支已推送到远端（CI 构建的是远端分支内容，本地未提交/未推送的改动不会包含）
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
PROJECT = SCRIPTS_DIR.parent
NS = PROJECT.name
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

# 控制台不支持个别 Unicode 符号时降级为 ?，避免直接崩溃
try:
    sys.stdout.reconfigure(errors='replace')
    sys.stderr.reconfigure(errors='replace')
except Exception:
    pass

try:
    from dev_channel import DEV_CHANNELS as _DEV_CHANNELS
except Exception:  # pragma: no cover - 仅作为开发版 APK 文件名兜底
    _DEV_CHANNELS = {}

WORKFLOW = 'dev-build.yml'
MODES = ('both', 'web', 'apk')
MODE_LABELS = {
    'both': '热更开发版 + 安装包开发版（both）',
    'apk': '仅安装包开发版（apk）',
    'web': '仅热更开发版（web）',
}
APP_TITLES = {
    'cx': 'TeHui',
    'sg': '赞美诗',
    'bible': 'Bible',
    'books': '书报',
}
DEFAULT_DEV_APKS = {
    'cx': 'TeHui-dev.apk',
    'sg': 'Hymn-dev.apk',
    'bible': 'bible-dev.apk',
    'books': 'Books-dev.apk',
}


def out(*args) -> None:
    print(*args, flush=True)


def ask(prompt: str, default: str = '') -> str:
    try:
        return input(prompt).strip() or default
    except EOFError:
        raise KeyboardInterrupt from None


def git_capture(*args: str):
    """执行 git 命令并捕获输出，返回 (returncode, stdout.strip())。"""
    try:
        proc = subprocess.run(
            ['git', *args], cwd=str(PROJECT),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding='utf-8', errors='replace',
        )
    except Exception:
        return 1, ''
    return proc.returncode, (proc.stdout or '').strip()


def config_repo() -> str:
    cfg = _DEV_CHANNELS.get(NS) or {}
    return str(cfg.get('repo') or '')


def repo_from_remote() -> str:
    rc, url = git_capture('remote', 'get-url', 'origin')
    if rc != 0 or not url:
        return ''
    m = re.search(r'github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$', url)
    return '%s/%s' % (m.group(1), m.group(2)) if m else ''


def dev_apk_name() -> str:
    cfg = _DEV_CHANNELS.get(NS) or {}
    return str(cfg.get('apk') or DEFAULT_DEV_APKS.get(NS, ''))


def read_base_version():
    """读取基础版本号：app_config.json（sg 为 package.json） → (version, 文件名)。"""
    for name in ('app_config.json', 'package.json'):
        p = PROJECT / name
        if not p.is_file():
            continue
        try:
            data = json.loads(p.read_text(encoding='utf-8'))
            ver = str(data.get('version') or '').strip()
        except Exception:
            ver = ''
        if ver:
            return ver, name
    return '', ''


def current_branch() -> str:
    rc, name = git_capture('rev-parse', '--abbrev-ref', 'HEAD')
    return name if rc == 0 and name and name != 'HEAD' else ''


def check_branch_state(branch: str, yes: bool, dry: bool) -> bool:
    """确认远端分支存在，并提醒未提交/未推送的本地改动不会进入 CI。"""
    if not dry:
        rc, _ = git_capture('ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/' + branch)
        if rc != 0:
            out('✗ 无法确认远端分支 origin/%s：请检查网络并确认分支已推送到 GitHub。' % branch)
            return False

    rc, dirty = git_capture('status', '--porcelain')
    if rc == 0 and dirty:
        out('⚠ 工作区有未提交改动：GitHub Actions 构建的是远端分支内容，本地改动不会包含在本次构建中。')
        if not dry and not yes and ask('仍要继续吗？(y/n，默认 n): ', default='n').lower() != 'y':
            return False

    rc, count = git_capture('rev-list', '--count', 'origin/%s..HEAD' % branch)
    if rc == 0:
        try:
            ahead = int(count or '0')
        except ValueError:
            ahead = 0
        if ahead > 0:
            out('⚠ 本地有 %d 个提交尚未推送到 origin/%s：CI 不会包含这些提交。' % (ahead, branch))
            if not dry and not yes and ask('仍要继续吗？(y/n，默认 n): ', default='n').lower() != 'y':
                return False
    return True


def run_capture(cmd, timeout=None):
    """执行外部命令并捕获文本输出。

    gh / git 的输出一律是 UTF-8，而 Windows 中文版默认用 GBK 解码子进程输出：
    一旦输出里出现非 GBK 字节（例如工作流名「开发版构建（热更 / 包更）」、中文提交信息），
    subprocess 的读线程就会抛 UnicodeDecodeError（异常在子线程里，主流程也拿不到输出）。
    因此这里统一指定 encoding='utf-8' + errors='replace'。
    """
    kwargs = dict(
        cwd=str(PROJECT),
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding='utf-8', errors='replace',
    )
    if timeout is not None:
        kwargs['timeout'] = timeout
    return subprocess.run([str(c) for c in cmd], **kwargs)


def gh_ready(gh: str) -> bool:
    if os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN'):
        return True
    try:
        proc = run_capture([gh, 'auth', 'status'])
    except Exception:
        return False
    return proc.returncode == 0


def trigger(gh: str, branch: str, mode: str, dry: bool):
    """触发 dev-build.yml，返回 (ok, run_info 或 None)。"""
    cmd = [gh, 'workflow', 'run', WORKFLOW, '--ref', branch, '-f', 'mode=' + mode]
    if dry:
        out('$ ' + ' '.join(cmd))
        return True, None

    try:
        proc = run_capture(cmd)
    except Exception as e:
        out('✗ 触发失败：%s' % e)
        return False, None
    if proc.returncode != 0:
        out('✗ 触发失败：')
        out((proc.stderr or proc.stdout or '').strip())
        out('提示：首次使用请先执行 `gh auth login`；也可到 GitHub Actions 页面手动运行「开发版构建（热更 / 包更）」。')
        return False, None

    # 只信任本次 dispatch 返回的 URL，同分支最近的任务可能来自其他人。
    match = re.search(r'https://github\.com/[^/\s]+/[^/\s]+/actions/runs/(\d+)\b', proc.stdout or proc.stderr or '')
    if not match:
        return True, None
    return True, {'databaseId': int(match.group(1)), 'url': match.group(0)}


def wait_run(gh: str, run_id, dry: bool) -> bool:
    """轮询运行状态直到 completed，返回是否 success。"""
    cmd = [gh, 'run', 'view', str(run_id), '--json', 'status,conclusion,url']
    if dry:
        out('$ ' + ' '.join(cmd))
        return True
    last = ''
    error_streak = 0
    while True:
        try:
            proc = run_capture(cmd, timeout=30)
        except Exception:
            proc = None
        if proc is not None and proc.returncode == 0:
            try:
                data = json.loads(proc.stdout or '{}')
            except Exception:
                data = {}
            if not isinstance(data, dict) or not data.get('status'):
                out('✗ 构建状态返回无效，请到 Actions 页面查看进度')
                return False
            error_streak = 0
            status = str(data.get('status') or '')
            conclusion = str(data.get('conclusion') or '')
            line = status + ('/' + conclusion if conclusion else '')
            if line and line != last:
                out('  运行状态: %s' % line)
                last = line
            if status == 'completed':
                if conclusion == 'success':
                    out('✓ 构建成功')
                return conclusion == 'success'
        else:
            error_streak += 1
            if error_streak >= 10:
                out('✗ 查询构建状态多次失败：gh run view %s' % run_id)
                return False
        time.sleep(10)


def download_apk(gh: str, mode: str, dry: bool, run_id=None) -> bool:
    """下载 dev 预发布的开发版 APK 与 dev-apk.json 到项目根目录。"""
    apk = dev_apk_name()
    if mode == 'web' or not apk or (not dry and not run_id):
        out('✗ 缺少本次安装包的构建信息，无法下载')
        return False
    cmd = [gh, 'release', 'download', 'dev',
           '--pattern', apk, '--pattern', 'dev-apk.json', '--dir']
    if dry:
        out('$ ' + ' '.join(cmd + ['<临时目录>']))
        return True
    try:
        # dev 是滚动预发布。先验证归属和内容，避免误用旧文件或覆盖上次的有效下载。
        with tempfile.TemporaryDirectory(dir=PROJECT) as temp:
            proc = run_capture(cmd + [temp])
            if proc.returncode != 0:
                raise RuntimeError((proc.stderr or proc.stdout or '').strip())
            src = Path(temp) / apk
            manifest = Path(temp) / 'dev-apk.json'
            meta = json.loads(manifest.read_text(encoding='utf-8'))
            if (meta.get('app') != NS or meta.get('channel') != 'dev' or meta.get('file') != apk
                    or str(meta.get('runId')) != str(run_id)):
                raise ValueError('预发布与本次构建不匹配或缺少 runId，请查看 Actions 运行记录')
            if src.stat().st_size != meta.get('size') or not meta['size']:
                raise ValueError('安装包大小不匹配')
            digest = hashlib.sha256()
            with src.open('rb') as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(block)
            if digest.hexdigest() != meta.get('sha256'):
                raise ValueError('安装包 SHA-256 不匹配')
            src.replace(PROJECT / apk)
            manifest.replace(PROJECT / manifest.name)
    except Exception as e:
        out('✗ 下载开发版 APK 失败：%s' % e)
        return False
    out('✓ 已下载：%s（version=%s, versionCode=%s, size=%s bytes）' % (
        apk, meta.get('version', '?'), meta.get('versionCode', '?'), meta.get('size', '?')))
    out('  位置：%s' % (PROJECT / apk))
    return True


def main(argv=None) -> int:
    try:
        return _main(argv)
    except KeyboardInterrupt:
        out('\n已取消本地操作（已提交的云端构建不受影响）')
        return 130


def _main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description='通过 GitHub Actions 触发开发版构建（dev-build.yml）')
    parser.add_argument('--mode', choices=MODES, default=None,
                        help='构建类型：both=热更+包更，apk=仅安装包，web=仅热更（不传则交互选择）')
    parser.add_argument('--ref', default=None, help='触发构建的远端分支（默认当前分支）')
    parser.add_argument('--wait', action='store_true', help='触发后等待构建结束')
    parser.add_argument('--download', action='store_true',
                        help='构建成功后下载开发版 APK 与 dev-apk.json 到项目根目录（隐含 --wait）')
    parser.add_argument('--yes', '-y', action='store_true', help='跳过确认')
    parser.add_argument('--dry-run', action='store_true', help='只打印将要执行的命令，不实际触发')
    args = parser.parse_args(argv)

    out('=' * 60)
    out('%s - 开发版构建（GitHub Actions）' % APP_TITLES.get(NS, NS))
    out('=' * 60)

    mode = args.mode
    if not mode:
        out('选择构建类型：')
        out('  1. 热更开发版 + 安装包开发版（both，推荐）')
        out('  2. 仅安装包开发版（apk）')
        out('  3. 仅热更开发版（web）')
        choice = ask('请输入 1/2/3（回车默认 1）: ', default='1')
        mode = {'1': 'both', '2': 'apk', '3': 'web'}.get(choice)
        if not mode:
            out('✗ 无效选择: %s' % choice)
            return 2

    if args.download and mode == 'web':
        parser.error('仅热更开发版不生成 APK，不能使用 --download')
    branch = (args.ref or '').strip() or current_branch()
    if not branch:
        out('✗ 当前处于 detached HEAD，请用 --ref <分支名> 指定远端分支')
        return 2

    repo = config_repo() or repo_from_remote()
    base_version, version_src = read_base_version()
    apk_name = dev_apk_name()
    wait = args.wait or args.download

    out()
    out('  构建类型 : %s' % MODE_LABELS.get(mode, mode))
    out('  远端仓库 : %s' % (repo or '(由 gh 自动识别)'))
    out('  远端分支 : %s' % branch)
    if base_version:
        out('  本地版本 : %s（来源 %s）；开发版版本由 CI 按远端内容计算' % (base_version, version_src))
    out()
    out('将触发 GitHub Actions 工作流 %s：' % WORKFLOW)
    if mode in ('both', 'web'):
        out('  · 热更开发版 → 发布到 dev-site 分支')
    if mode in ('both', 'apk'):
        out('  · 安装包开发版 → %s + dev-apk.json 覆盖上传到 dev 预发布' % (apk_name or '<App>-dev.apk'))
    out()

    if not check_branch_state(branch, args.yes, args.dry_run):
        out('已取消')
        return 0 if args.dry_run else 1

    if args.dry_run:
        gh = shutil.which('gh') or 'gh'
        trigger(gh, branch, mode, True)
        if wait:
            wait_run(gh, '<run_id>', True)
        if args.download:
            download_apk(gh, mode, True)
        out()
        out('（dry-run：未实际触发构建）')
        return 0

    gh = shutil.which('gh')
    if not gh:
        out('✗ 未找到 GitHub CLI（gh）。请先安装 https://cli.github.com/ 并执行 `gh auth login`')
        if repo:
            out('  也可到 GitHub 页面手动运行：https://github.com/%s/actions/workflows/%s' % (repo, WORKFLOW))
        return 1
    if not gh_ready(gh):
        out('✗ gh 尚未登录：请先执行 `gh auth login`（或设置环境变量 GH_TOKEN / GITHUB_TOKEN）')
        if repo:
            out('  也可到 GitHub 页面手动运行：https://github.com/%s/actions/workflows/%s' % (repo, WORKFLOW))
        return 1

    if not args.yes:
        if ask('确认开始构建？(y/n): ', default='n').lower() != 'y':
            out('已取消')
            return 0

    out('正在触发 GitHub Actions ...')
    ok, run = trigger(gh, branch, mode, False)
    if not ok:
        return 1

    run_id = run.get('databaseId') if run else None
    if run and run.get('url'):
        out('✓ 已触发：%s' % run['url'])
    elif run_id:
        out('✓ 已触发（run id: %s）' % run_id)
    else:
        out('✓ 已提交触发请求（未返回运行链接，请到 Actions 页面查看）')
        if repo:
            out('  https://github.com/%s/actions' % repo)

    success = True
    if wait:
        if not run_id:
            out('✗ gh 未返回本次运行链接，无法等待或下载。请到 Actions 查看进度，勿重复提交；建议升级 gh')
            return 1
        out()
        out('等待构建结束（Ctrl+C 可退出等待，云端构建不受影响）...')
        success = wait_run(gh, run_id, False)
        if not success:
            out('✗ 构建未成功：可执行 `gh run view %s --log-failed` 查看失败日志' % run_id)
            return 1

    if args.download:
        out()
        return 0 if download_apk(gh, mode, False, run_id) else 1

    if success and wait and mode in ('both', 'apk') and not args.yes:
        out()
        if ask('是否下载开发版 APK 到项目根目录？(y/n，默认 y): ', default='y').lower() == 'y':
            return 0 if download_apk(gh, mode, False, run_id) else 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
