#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""YSZ 源文件 → 章节文本 的提取质量探针。

用途：改动 process_ysz_books.py 的提取逻辑后，用它对比改前/改后的整体质量，
避免"修一处压平、另一处丢正文"。

用法：
    python tools/probe_ysz_quality.py                 # 打印汇总
    python tools/probe_ysz_quality.py out.json        # 另存逐页明细

关注指标：
    total_chars      提取出的总字符数（明显下降 = 有正文丢失）
    giant500/2000    单行 >500 / >2000 字的行数（源站用 div/<br> 分段，
                     被压平时会出现整章一行的"巨行"）
    maxlen           最长单行
"""
import glob
import json
import os
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))

from process_ysz_books import extract_html_chapter, normalize_url  # noqa: E402

SKIP_FILES = {'Zo.txt', 'CJ.txt', 'Y11.txt', 'DE.txt'}


def iter_pages(input_dir: Path):
    """按 key= 行切分 ysz 缓存文件，逐页产出 (url, html_or_markdown)"""
    for f in sorted(glob.glob(str(input_dir / '*.txt'))):
        if os.path.basename(f) in SKIP_FILES:
            continue
        text = open(f, encoding='utf-8', errors='replace').read()
        url, buf = None, []
        for line in text.split('\n'):
            if line.startswith('key='):
                if url and buf:
                    yield url, '\n'.join(buf)
                url = normalize_url(line[4:].strip())
                buf = []
            else:
                buf.append(line)
        if url and buf:
            yield url, '\n'.join(buf)


def main(argv):
    input_dir = BASE_DIR / 'resource' / 'ysz'
    if not input_dir.is_dir():
        print(f'✗ 源目录不存在: {input_dir}')
        return 1

    rows, failed = [], 0
    for url, text in iter_pages(input_dir):
        try:
            r = extract_html_chapter(text)
        except Exception as e:  # noqa: BLE001 - 探针需要继续统计其余页面
            r = None
            rows.append({'url': url, 'error': str(e)[:200]})
        if not r:
            failed += 1
            if rows and rows[-1].get('url') != url:
                rows.append({'url': url, 'empty': True})
            continue
        lines = r['content'].split('\n')
        lengths = [len(x) for x in lines]
        rows.append({
            'url': url,
            'title': r['title'][:80],
            'chars': len(r['content']),
            'lines': len(lines),
            'maxlen': max(lengths) if lengths else 0,
            'giant500': sum(1 for n in lengths if n > 500),
            'giant2000': sum(1 for n in lengths if n > 2000),
        })

    ok = [r for r in rows if 'chars' in r]
    summary = {
        'pages': len(rows),
        'failed': failed,
        'total_chars': sum(r['chars'] for r in ok),
        'total_lines': sum(r['lines'] for r in ok),
        'pages_with_giant500': sum(1 for r in ok if r['giant500']),
        'giant500_lines': sum(r['giant500'] for r in ok),
        'pages_with_giant2000': sum(1 for r in ok if r['giant2000']),
        'giant2000_lines': sum(r['giant2000'] for r in ok),
        'maxlen': max((r['maxlen'] for r in ok), default=0),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if len(argv) > 1:
        with open(argv[1], 'w', encoding='utf-8') as f:
            json.dump({'summary': summary, 'rows': rows}, f, ensure_ascii=False, indent=1)
        print(f'逐页明细: {argv[1]}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
