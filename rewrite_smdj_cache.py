#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
用 pdb 版《生命读经》文本重写 ysz 缓存源文件中 smdj8 的内容。

背景：现有 smdj8 数据抓取自网页 HTML，存在系统性用字错误（借/藉、吗/么、象/像）、
数字被转中文数字、部分标题缺副标题。pdb 版文本（resource/smdj/生命读经.txt）质量更高。

做法：保持构建链路完全不变 —— 不改 process_ysz_books.py / ysz_to_md.py 一行代码，
只把 resource/ysz/*.txt 缓存中 1984 个 `key=http://mana.stmn1.com/smdj8/NNNN.html`
文档块的内容，重写为按 smdj8 HTML DOM 结构生成的、来自 pdb 文本的页面。

生成的文档块结构与现有 smdj8 页面同构（_extract_smdj8_chapter 期望的 DOM）：
  <title>《卷名生命读经》篇标题</title>
  <div id="tabcontent"><ul name="tabul"><li><div>
    <p class="text12_150">篇标题</p>      ← 章节标题（提取时跳过，仅用于 DOM 完整性）
    <p class="AA">正文段落</p>
    <p class="YY">小节标题</p>            ← 提取为 ## 标题
  </div></li></ul></div>

用法：
  python rewrite_smdj_cache.py            # 执行重写（自动备份原缓存）
  python rewrite_smdj_cache.py --verify # 只校验，不写入
"""

import argparse
import html as html_mod
import json
import re
import shutil
import sys
from pathlib import Path

BASE_DIR = Path(__file__).parent
sys.path.insert(0, str(BASE_DIR))

from process_ysz_books import parse_zo_index  # noqa: E402
from smdj_txt_to_json import parse_txt, BOOK_MAP  # noqa: E402

YSZ_DIR = BASE_DIR / 'resource' / 'ysz'
SMDJ_TXT = BASE_DIR / 'resource' / 'smdj' / '生命读经.txt'
BACKUP_DIR = BASE_DIR / 'resource' / 'ysz' / '.smdj8-backup'

KEY_PREFIX = 'key='


def load_smdj8_skeleton():
    """从 Zo.txt 解析 smdj8 系列：[(卷名, [(url, zo_title), ...]), ...]"""
    skeleton = parse_zo_index(YSZ_DIR / 'Zo.txt')
    groups = skeleton['series']['smdj8']['groups']
    out = []
    for g in groups:
        chapters = g.get('chapters') or []
        if not chapters:
            continue
        out.append((g.get('name', ''), chapters))
    return out


def chapter_to_html(book_full: str, title: str, md_content: str) -> str:
    """一篇内容 → smdj8 DOM 结构 HTML 文档块（不含 key= 行）"""
    paras = []
    for line in md_content.split('\n'):
        line = line.strip()
        if not line:
            continue
        if line.startswith('## '):
            text = line[3:].strip()
            paras.append(f'    <p class="YY">{html_mod.escape(text)}</p>')
        else:
            paras.append(f'    <p class="AA">{html_mod.escape(line)}</p>')
    body = '\n'.join(paras)
    full_title = f'《{book_full}生命读经》{title}'
    return (
        f'<title>{html_mod.escape(full_title)}</title>\n'
        '<div id="tabcontent">\n'
        '  <ul name="tabul">\n'
        '  <li><div>\n'
        f'    <p class="text12_150">{html_mod.escape(title)}</p>\n'
        f'{body}\n'
        '  </div></li>\n'
        '  </ul>\n'
        '</div>'
    )


def rewrite(show_only: bool = False):
    # 1. 骨架与 pdb 篇目对齐
    skeleton = load_smdj8_skeleton()
    books = parse_txt(SMDJ_TXT)
    if len(skeleton) != len(books):
        raise SystemExit(f'卷数不一致: Zo.txt={len(skeleton)} pdb={len(books)}')

    # url -> (book_full, title, content)
    url_map = {}
    mismatches = []
    for (gname, chapters), chapters_data in zip(skeleton, books):
        book_full = gname  # Zo.txt 卷名（如「创」）；HTML title 里用全卷名
        # 全卷名：与 BOOK_MAP 短名对应找全名
        full = next((bf for bf, short in BOOK_MAP if short == gname), gname)
        if len(chapters) != len(chapters_data):
            mismatches.append(
                f'{gname}: Zo.txt={len(chapters)} 篇, pdb={len(chapters_data)} 篇')
            continue
        for ch, data in zip(chapters, chapters_data):
            url = ch['url'].strip()
            url_map[url] = (full, data['title'], data['content'])

    if mismatches:
        for m in mismatches:
            print('  ⚠ 篇数不一致:', m)
        raise SystemExit('存在篇数不一致的卷，中止重写')

    print(f'对齐完成: {len(skeleton)} 卷, {len(url_map)} 篇 URL 映射')

    if show_only:
        return url_map

    # 2. 备份并重写缓存文件
    if not BACKUP_DIR.exists():
        BACKUP_DIR.mkdir(parents=True)

    total_blocks = 0
    for txt_file in sorted(YSZ_DIR.glob('*.txt')):
        if txt_file.name == 'Zo.txt':
            continue
        text = txt_file.read_text(encoding='utf-8')
        if 'key=http://mana.stmn1.com/smdj8/' not in text:
            continue

        # 备份（首次）
        backup = BACKUP_DIR / txt_file.name
        if not backup.exists():
            shutil.copy2(txt_file, backup)

        # 按 key= 行分块重组
        out_lines = []
        current_url = None
        wrote_smdj = False
        pending = []  # 当前块的原始行（重写时丢弃）
        smdj_blocks_here = 0
        for line in text.split('\n'):
            if line.startswith(KEY_PREFIX):
                # 收尾上一块
                if current_url is not None:
                    if current_url in url_map:
                        book_full, title, content = url_map[current_url]
                        out_lines.append(KEY_PREFIX + current_url)
                        out_lines.append(chapter_to_html(book_full, title, content))
                        smdj_blocks_here += 1
                    else:
                        out_lines.append(KEY_PREFIX + current_url)
                        out_lines.extend(pending)
                current_url = line[len(KEY_PREFIX):].strip()
                pending = []
            else:
                if current_url is not None:
                    pending.append(line)
                else:
                    # key= 之前的头部
                    out_lines.append(line)
        # 收尾最后一块
        if current_url is not None:
            if current_url in url_map:
                book_full, title, content = url_map[current_url]
                out_lines.append(KEY_PREFIX + current_url)
                out_lines.append(chapter_to_html(book_full, title, content))
                smdj_blocks_here += 1
            else:
                out_lines.append(KEY_PREFIX + current_url)
                out_lines.extend(pending)

        if smdj_blocks_here:
            txt_file.write_text('\n'.join(out_lines), encoding='utf-8')
            total_blocks += smdj_blocks_here
            print(f'  ✓ {txt_file.name}: 重写 {smdj_blocks_here} 块')

    print(f'共重写 {total_blocks} 个 smdj8 缓存块')
    if total_blocks != len(url_map):
        print(f'⚠ 数量不符: 期望 {len(url_map)}, 实际 {total_blocks}')
        return 1
    print(f'原缓存已备份到: {BACKUP_DIR}')
    return 0


def verify():
    """重写后校验：重新跑 lookup + 提取，比对与 pdb 解析结果一致"""
    from process_ysz_books import build_content_lookup, _lookup_and_extract
    skeleton = load_smdj8_skeleton()
    books = parse_txt(SMDJ_TXT)
    lookup = build_content_lookup(YSZ_DIR)

    n_ch = n_bad = 0
    bad_samples = []
    for (gname, chapters), chapters_data in zip(skeleton, books):
        for ch, data in zip(chapters, chapters_data):
            extracted = _lookup_and_extract(ch['url'], lookup)
            if not extracted:
                n_bad += 1
                if len(bad_samples) < 5:
                    bad_samples.append(f'{ch["url"]}: 提取失败')
                continue
            title = extracted.get('title', '')
            content = extracted.get('content', '')
            # 标题比对（忽略空白差异）
            if re.sub(r'\s', '', title) != re.sub(r'\s', '', data['title']):
                n_bad += 1
                if len(bad_samples) < 5:
                    bad_samples.append(
                        f'{ch["url"]}\n    期望标题: {data["title"]}\n    实际标题: {title}')
                continue
            # 正文比对：HTML 提取路径把标题段记为 "\n## X\n"、正文段原样 join；
            # 且 _extract_smdj8_ul 对段落文本做 re.sub(r'\s+',' ')（全角空格→半角），
            # 期望值构造需应用同一变换，比对的是"管线应输出" vs "管线实际输出"
            def _norm(t):
                return re.sub(r'\s+', ' ', t)
            expect_lines = []
            for line in data['content'].split('\n'):
                line = line.strip()
                if not line:
                    continue
                expect_lines.append(f'\n## {_norm(line[3:].strip())}\n' if line.startswith('## ') else _norm(line))
            expected = '\n'.join(expect_lines).strip()
            actual = content.strip()
            if expected != actual:
                n_bad += 1
                if len(bad_samples) < 5:
                    pos = next((i for i, (a, b) in enumerate(zip(actual, expected)) if a != b),
                               min(len(actual), len(expected)))
                    bad_samples.append(
                        f'{ch["url"]}\n    正文不一致 @~{pos}\n    期望: {expected[max(0,pos-30):pos+30]!r}\n    实际: {actual[max(0,pos-30):pos+30]!r}')
                continue
            n_ch += 1
    print(f'校验: {n_ch} 篇通过, {n_bad} 篇不一致')
    for s in bad_samples:
        print('  ✗', s)
    return 0 if n_bad == 0 else 1


def main():
    ap = argparse.ArgumentParser(description='用 pdb 文本重写 smdj8 ysz 缓存')
    ap.add_argument('--verify', action='store_true', help='只校验，不重写')
    args = ap.parse_args()
    if args.verify:
        return verify()
    return rewrite()


if __name__ == '__main__':
    sys.exit(main())
