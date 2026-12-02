# -*- coding: utf-8 -*-
"""
从圣经项目（bible）的 SQLite 数据库生成前端解析器所需的静态元数据。

产物（写入 books 仓库 src/static/js/）：
  1. bible-books-meta.js — 书卷表（缩写/全名/章数）+ 每章最大节数
     （供 ref-parser.js / ref-detector.js 做引用校验：
       越界章节/节数拒绝，如「约四十」→ 约翰福音仅 21 章 → 误识别被否决）

数据源：bible 项目的 resource/zh_rcv.db（恢复本简体库）。
表结构（与 bible 项目 ref_link_parser.RefParser.from_project_db 同一读法）：
  book_name(book_index, name, acronym_name, _id)  — 每卷多行（中文/英文），取中文简称、
                                                     同卷简繁并存时优先简体
  content(book_index, chapter, section)           — 逐节经文表，MAX(section) = 每章节数

用法：
  python tools/export_bible_meta.py                     # 默认 ../bible/resource/zh_rcv.db
  python tools/export_bible_meta.py --db G:/.../zh_rcv.db
  python tools/export_bible_meta.py --out src/static/js
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT_ROOT = HERE.parent
DEFAULT_DB = PROJECT_ROOT.parent / "bible" / "resource" / "zh_rcv.db"
DEFAULT_OUT = PROJECT_ROOT / "src" / "static" / "js"

# 与 bible 项目 ref_link_parser.py 一致：同卷简繁两行时优先简体写法
_TRAD_RE = re.compile(r"[創書詩傳賽結彌鴻該亞瑪約羅門來猶啟後註節見與參標題點處並]")
_HAN_RE = re.compile(r"[\u4e00-\u9fff]")


def load_books(conn: sqlite3.Connection):
    """读 book_name → {idx: (name, abbr)}，同卷取中文行、简体优先。"""
    rows = conn.execute(
        "SELECT book_index, name, acronym_name, _id FROM book_name ORDER BY book_index, _id"
    ).fetchall()
    chosen = {}
    for idx, name, abbr in [(int(r[0]), str(r[1] or ""), str(r[2] or "")) for r in rows]:
        if not abbr or not _HAN_RE.search(abbr):
            continue  # 跳过英文行（Eph. / 1 John 等）
        prev = chosen.get(idx)
        if prev is None or (_TRAD_RE.search(prev[1]) and not _TRAD_RE.search(abbr)):
            chosen[idx] = (name, abbr)
    return chosen


def load_verse_counts(conn: sqlite3.Connection):
    """读 content → {book_idx: [每章最大节号]}（1 起下标 = 章）。"""
    vc = {}
    for b, ch, mx in conn.execute(
        "SELECT book_index, chapter, MAX(section) FROM content "
        "GROUP BY book_index, chapter ORDER BY book_index, chapter"
    ):
        b, ch, mx = int(b), int(ch), int(mx)
        arr = vc.setdefault(b, [])
        while len(arr) < ch:
            arr.append(0)
        arr[ch - 1] = mx
    return vc


def build_meta(db_path: Path) -> dict:
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        books_raw = load_books(conn)
        vc = load_verse_counts(conn)
    finally:
        conn.close()

    books = []
    for idx in sorted(books_raw):
        name, abbr = books_raw[idx]
        chapters = len(vc.get(idx, []))
        books.append({"i": idx, "n": name, "a": abbr, "c": chapters})
    if len(books) != 66:
        print(f"⚠ 书卷数异常：{len(books)}（预期 66）", file=sys.stderr)
    return {"books": books, "vc": {str(k): v for k, v in vc.items()}}


def render_js(meta: dict) -> str:
    payload = json.dumps(meta, ensure_ascii=False, separators=(",", ":"))
    total_v = sum(len(v) for v in meta["vc"].values())
    header = (
        "/* eslint-disable */\n"
        "/**\n"
        " * bible-books-meta.js — 圣经书卷元数据（构建生成，勿手改）\n"
        " *\n"
        " * 由 tools/export_bible_meta.py 从 bible 项目 resource/zh_rcv.db 生成：\n"
        " *   books : 66 卷 {i 书号, n 全名, c 章数, a 简称}\n"
        f" *   vc    : 每卷各章最大节号（{total_v} 章有效）\n"
        " * 供 ref-parser.js（圣经引用识别引擎）做章/节越界校验。\n"
        " */\n"
    )
    return header + "window.BK_BIBLE_BOOKS_META = " + payload + ";\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=DEFAULT_DB, help="bible 项目 zh_rcv.db 路径")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT, help="输出目录（默认 src/static/js）")
    args = ap.parse_args()

    if not args.db.exists():
        print(f"✗ 数据库不存在：{args.db}\n"
              f"  请确认 bible 项目位于 {DEFAULT_DB.parent.parent}，或用 --db 指定路径。", file=sys.stderr)
        return 1

    meta = build_meta(args.db)
    out_path = (args.out / "bible-books-meta.js").resolve()
    out_path.write_text(render_js(meta), encoding="utf-8")

    n_books = len(meta["books"])
    n_ch = sum(b["c"] for b in meta["books"])
    size_kb = out_path.stat().st_size / 1024
    print(f"✓ 已生成 {out_path}")
    print(f"  书卷 {n_books} 卷 / {n_ch} 章；文件 {size_kb:.1f} KB")
    abbrs = " ".join(b["a"] for b in meta["books"][:12])
    print(f"  简称示例：{abbrs} …")
    return 0


if __name__ == "__main__":
    sys.exit(main())
